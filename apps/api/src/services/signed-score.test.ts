import {
  generatePersona,
  koperasiPoolFactoryAbi,
  type PersonaData,
  type PersonaId,
  type SourceKind,
  toUnits,
} from "@lokartha/shared";
import { asc, desc, eq } from "drizzle-orm";
import {
  encodePacked,
  type Hex,
  keccak256,
  recoverTypedDataAddress,
  stringToBytes,
} from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import { createIcsStore } from "../db/ics-store";
import {
  attestations,
  auditLog,
  borrowers,
  chainCommitments,
  creditScores,
  extractedFeatures,
  icsInputs,
  relayerJobs,
  signedScores,
} from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { registerJobHandlers } from "../relayer/register";
import {
  seedBorrowerMember,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { DEV_WITNESSES, signProof } from "../test/proofs";
import { IcsService } from "./ics";
import {
  hasCurrentSignedScore,
  MIN_SCORE_LIFE_S,
  REGISTRY_ATTESTATION_TTL_S,
  SCORE_TTL_S,
  signScore,
  storedSignedScore,
} from "./signed-score";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

/** 2026-11-01T00:00Z: the day of the personas' application date. */
const NOW_MS = Date.UTC(2026, 10, 1);
const NOW_S = NOW_MS / 1000;
const PNG = new Uint8Array(1024).fill(0);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const consent = (
  kind: string,
  sources: string[],
  purpose: string,
): Record<string, unknown> => ({
  kind,
  textVersion: "2026-11-v1",
  scope: { sources, periodDays: 90, purpose, retentionDays: 365 },
});
const cashflow = consent(
  "cashflow_scoring",
  ["bank", "qris", "payroll"],
  "Cashflow scoring for a loan application",
);
const credit = consent(
  "credit_history_review",
  ["ideb"],
  "Credit history review for a loan application",
);

const LANCAR = "warung_qris_lancar";
const BERGAJI = "pekerja_informal_bergaji";
const REUSED = "rekening_dipakai_dua_pemohon";

const SCORE_TYPES = {
  Score: [
    { name: "applicationRef", type: "bytes32" },
    { name: "grade", type: "uint8" },
    { name: "recommendedLimit", type: "uint256" },
    { name: "recommendedWeeks", type: "uint8" },
    { name: "featureCommitment", type: "bytes32" },
    { name: "attestationsHash", type: "bytes32" },
    { name: "rulesVersion", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

interface Applied {
  applicationId: string;
  applicationRef: string;
  applicantRef: string;
  did: string;
  officerDid: string;
}

describe.skipIf(skip)("signed score", () => {
  let chain: TestChain;
  let chainConfig: ApiConfig["chain"];
  let t: TestApp;
  let clients: ReturnType<typeof chainClients>;

  beforeAll(async () => {
    chain = await testChain();
    chainConfig = {
      rpcUrl: chain.rpcUrl,
      chainId: chain.deployments.chainId,
      keys: {
        relayer: chain.keys.relayer,
        attestor: chain.keys.attestor,
        scorer: chain.keys.scorer,
        bridge: chain.keys.bridge,
      },
      feeRecipient: chain.deployments.roles.deployer,
      deployments: chain.deployments,
    };
    clients = chainClients(chainConfig);
    t = await testApp(
      { devWitnesses: DEV_WITNESSES, chain: chainConfig },
      NOW_MS,
    );
    // The registry judges `periodEnd` by block time: run the chain on the
    // test clock, a minute past the evidence period's end.
    const response = await fetch(chain.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setTime",
        params: [NOW_S + 60],
      }),
    });
    expect(response.ok).toBe(true);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  /** A koperasi with a real pool and one borrower with both consents. */
  async function enroll(
    slug: string,
    persona: string,
    amount = 2_000_000,
  ): Promise<Applied> {
    const koperasi = await seedKoperasi(t, slug);
    await seedPool(t, koperasi.koperasiId, chain);
    const did = `did:privy:${slug}-borrower`;
    await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
    const kyc = new FormData();
    kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
    kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
    kyc.set("fixtureId", persona);
    kyc.set("koperasiId", koperasi.koperasiId);
    expect((await t.callForm(did, "POST", "/kyc", kyc)).status).toBe(201);
    for (const body of [cashflow, credit]) {
      const response = await t.call(did, "POST", "/consents", {
        ...body,
        koperasiId: koperasi.koperasiId,
      });
      expect(response.status).toBe(201);
    }
    const created = await t.call(did, "POST", "/applications", {
      koperasiId: koperasi.koperasiId,
      amount,
      tenorWeeks: 8,
      purpose: "stok barang",
    });
    expect(created.status).toBe(201);
    const application = (await created.json()) as {
      id: string;
      applicationRef: string;
    };
    const rows = await t.db.select().from(borrowers);
    const borrower = rows.find((row) => row.koperasiId === koperasi.koperasiId);
    if (!borrower) throw new Error("no borrower");
    return {
      applicationId: application.id,
      applicationRef: application.applicationRef,
      applicantRef: borrower.applicantRef,
      did,
      officerDid: koperasi.officerDid,
    };
  }

  async function prove(
    applied: Applied,
    persona: PersonaData,
    kind: SourceKind,
  ): Promise<void> {
    const proof = await signProof(
      persona,
      kind,
      {
        applicationRef: applied.applicationRef,
        applicantRef: applied.applicantRef,
      },
      { timestampS: NOW_S - 60 },
    );
    const response = await t.call(
      applied.did,
      "POST",
      `/applications/${applied.applicationId}/proofs`,
      { proof },
    );
    expect(response.status).toBe(201);
  }

  /** The persona's proofs of `kinds`, then the features. */
  async function extracted(
    applied: Applied,
    personaId: string,
    kinds: SourceKind[],
  ): Promise<void> {
    const persona = generatePersona(personaId as PersonaId);
    for (const kind of kinds) await prove(applied, persona, kind);
    const response = await t.call(
      applied.did,
      "POST",
      `/applications/${applied.applicationId}/features`,
    );
    expect(response.status).toBe(201);
  }

  async function drainAll(): Promise<void> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, fixedClock(NOW_MS));
    const result = await drain({
      db: t.db,
      clients,
      clock: fixedClock(NOW_MS),
      handlers,
      receiptPollMs: 50,
    });
    expect(result).toMatchObject({ reverted: 0, failed: 0, needsReconcile: 0 });
  }

  const scores = (applied: Applied, did = applied.did): Promise<Response> =>
    t.call(did, "POST", `/applications/${applied.applicationId}/scores`);
  const sign = (applied: Applied, did = applied.did): Promise<Response> =>
    t.call(did, "POST", `/applications/${applied.applicationId}/scores/sign`);
  const read = (applied: Applied): Promise<Response> =>
    t.call(applied.did, "GET", `/applications/${applied.applicationId}/scores`);

  /**
   * The ids the score covers: the newest attestation row of each kind in the
   * order bank, qris, payroll, as the service picks them.
   */
  async function attestationIds(): Promise<Hex[]> {
    const rows = await t.db
      .select()
      .from(attestations)
      .orderBy(asc(attestations.createdAt), asc(attestations.id));
    const ids: Hex[] = [];
    for (const kind of ["bank", "qris", "payroll"]) {
      const newest = rows.findLast((row) => row.kind === kind);
      if (newest?.attestationId) ids.push(newest.attestationId as Hex);
    }
    return ids;
  }

  const latestRow = async () => {
    const [row] = await t.db
      .select()
      .from(signedScores)
      .orderBy(desc(signedScores.createdAt), desc(signedScores.id))
      .limit(1);
    if (!row) throw new Error("no signed score");
    return row;
  };

  /**
   * The latest signed score of the application, checked against the chain and
   * the SCORER address. `limit` is the Rupiah limit the scores response gave.
   */
  async function expectSignedOnChain(
    applied: Applied,
    kinds: string[],
    limit: number,
  ): Promise<void> {
    const row = await latestRow();
    const stored = row.score as Record<string, string | number>;
    const score = {
      applicationRef: stored.applicationRef as Hex,
      grade: Number(stored.grade),
      recommendedLimit: BigInt(stored.recommendedLimit as string),
      recommendedWeeks: Number(stored.recommendedWeeks),
      featureCommitment: stored.featureCommitment as Hex,
      attestationsHash: stored.attestationsHash as Hex,
      rulesVersion: stored.rulesVersion as Hex,
      nonce: BigInt(stored.nonce as string),
      deadline: BigInt(stored.deadline as string),
    };
    const { factory, chainId } = chain.deployments;

    // The factory computes the very digest the server stored.
    expect(
      await clients.public.readContract({
        address: factory,
        abi: koperasiPoolFactoryAbi,
        functionName: "scoreDigest",
        args: [score],
      }),
    ).toBe(row.digest);
    expect(
      await recoverTypedDataAddress({
        domain: {
          name: "Lokartha Pool Factory",
          version: "1",
          chainId,
          verifyingContract: factory,
        },
        types: SCORE_TYPES,
        primaryType: "Score",
        message: score,
        signature: row.signature as Hex,
      }),
    ).toBe(chain.deployments.roles.scorer);

    // The ids kept with the score are the confirmed ones, in order, and hash to the signed value.
    const ids = await attestationIds();
    expect(ids.length).toBe(kinds.length);
    expect(row.attestationIds).toEqual(ids);
    expect(
      keccak256(
        encodePacked(
          ids.map(() => "bytes32" as const),
          ids,
        ),
      ),
    ).toBe(score.attestationsHash);
    const kept = await storedSignedScore(t.db, applied.applicationId);
    expect(kept?.attestationIds).toEqual(ids);
    expect(kept?.signature).toBe(row.signature);

    expect(score.applicationRef).toBe(loanIdOf(applied.applicationRef));
    expect(score.rulesVersion).toBe(keccak256(stringToBytes("ics-1.1.0")));
    expect(score.recommendedLimit).toBe(toUnits(limit));
    expect(score.recommendedWeeks).toBeGreaterThan(0);
    expect(row.nonce).toBe(score.nonce.toString());
    expect(row.deadline.getTime()).toBe(Number(score.deadline) * 1000);

    // The feature commitment is the stored one, over the extractor's output hash.
    const [feature] = await t.db
      .select()
      .from(chainCommitments)
      .where(eq(chainCommitments.kind, "feature"));
    expect(score.featureCommitment).toBe(feature?.commitment);
    const [features] = await t.db.select().from(extractedFeatures);
    expect(feature?.preimageHash).toBe(
      keccak256(
        stringToBytes(JSON.stringify({ outputHash: features?.outputHash })),
      ),
    );
  }

  /** What the scores endpoint answers: the limit in Rupiah and whether it is signed. */
  async function readScore(
    applied: Applied,
  ): Promise<{ limit: number; signed: boolean; grade: string }> {
    return (await (await read(applied)).json()) as {
      limit: number;
      signed: boolean;
      grade: string;
    };
  }

  const direct = (
    clock = fixedClock(NOW_MS),
  ): Parameters<typeof signScore>[0] => ({
    db: t.db,
    config: { columnKey: testConfig.columnKey, chain: chainConfig },
    clock,
    ics: new IcsService(createIcsStore(t.db)),
  });

  it("waits for the chain: signed false, 409 on the sign route, until the drain", async () => {
    const applied = await enroll("sign-wait", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);

    const first = await scores(applied);
    expect(first.status).toBe(201);
    const pendingBody = (await first.json()) as {
      signed: boolean;
      limit: number;
    };
    expect(pendingBody.signed).toBe(false);
    expect(await t.db.select().from(signedScores)).toHaveLength(0);
    const pending = await sign(applied);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "ATTESTATIONS_PENDING" });
    const unsigned = (await (await read(applied)).json()) as {
      signed: boolean;
    };
    expect(unsigned.signed).toBe(false);

    await drainAll();

    const signed = await sign(applied);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({
      signed: true,
      deadline: new Date((NOW_S + SCORE_TTL_S) * 1000).toISOString(),
    });
    await expectSignedOnChain(applied, ["bank", "qris"], pendingBody.limit);
    expect((await readScore(applied)).signed).toBe(true);
  });

  it("signs on the first score when the chain is ready, once, and replays it", async () => {
    const applied = await enroll("sign-ready", BERGAJI);
    await extracted(applied, BERGAJI, ["bank", "payroll"]);
    await drainAll();

    const first = await scores(applied);
    expect(first.status).toBe(201);
    const body = (await first.json()) as { signed: boolean; limit: number };
    expect(body.signed).toBe(true);
    const [stored] = await t.db.select().from(signedScores);
    await expectSignedOnChain(applied, ["bank", "payroll"], body.limit);

    const again = await scores(applied);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { signed: boolean }).signed).toBe(true);
    expect((await sign(applied)).status).toBe(200);
    const rows = await t.db.select().from(signedScores);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signature).toBe(stored?.signature);
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "score.signed"));
    expect(audits).toHaveLength(1);
  });

  it("lets an officer of the koperasi sign, and nobody else", async () => {
    const applied = await enroll("sign-who", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    expect((await scores(applied)).status).toBe(201);
    await drainAll();

    expect((await sign(applied, "did:privy:stranger")).status).toBe(404);
    expect((await sign(applied, applied.officerDid)).status).toBe(200);
    await expectSignedOnChain(
      applied,
      ["bank", "qris"],
      (await readScore(applied)).limit,
    );
  });

  it("is pending while the application is not yet confirmed on chain", async () => {
    const applied = await enroll("sign-submit", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    await t.admin
      .update(relayerJobs)
      .set({ status: "sent" })
      .where(eq(relayerJobs.idempotencyKey, `submit:${applied.applicationId}`));

    const response = await scores(applied);
    expect(response.status).toBe(201);
    expect(((await response.json()) as { signed: boolean }).signed).toBe(false);
    expect((await sign(applied)).status).toBe(409);

    await t.admin
      .update(relayerJobs)
      .set({ status: "confirmed" })
      .where(eq(relayerJobs.idempotencyKey, `submit:${applied.applicationId}`));
    expect((await sign(applied)).status).toBe(200);
  });

  it("is pending while one attestation has no confirmed job", async () => {
    const applied = await enroll("sign-attest", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    const [qris] = await t.db
      .select()
      .from(attestations)
      .where(eq(attestations.kind, "qris"));
    await t.admin
      .update(attestations)
      .set({ attestationId: null })
      .where(eq(attestations.id, qris?.id ?? ""));

    expect((await scores(applied)).status).toBe(201);
    expect((await sign(applied)).status).toBe(409);
    expect(await t.db.select().from(signedScores)).toHaveLength(0);
  });

  it("ignores an older attestation row of a kind once a newer one is confirmed", async () => {
    const applied = await enroll("sign-newest", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    // Superseded evidence: an older bank row whose job never confirmed.
    await t.admin.insert(attestations).values({
      applicationId: applied.applicationId,
      kind: "bank",
      commitment: `0x${"11".repeat(32)}`,
      saltEnc: "v1:x",
      periodEnd: 1,
      nullifier: `0x${"22".repeat(32)}`,
      createdAt: new Date(NOW_MS - 86_400_000),
    });

    const response = await scores(applied);
    expect(response.status).toBe(201);
    const body = (await response.json()) as { signed: boolean; limit: number };
    expect(body.signed).toBe(true);
    await expectSignedOnChain(applied, ["bank", "qris"], body.limit);
  });

  it("answers 409 FEATURES_CHANGED on the sign route once the score is stale", async () => {
    const applied = await enroll("sign-stale", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    expect((await scores(applied)).status).toBe(201);
    await drainAll();
    const [inputs] = await t.admin.select().from(icsInputs);
    await t.admin.update(icsInputs).set({
      input: {
        ...(inputs?.input as Record<string, unknown>),
        accountAgeMonths: 1,
      },
    });

    const response = await sign(applied);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "FEATURES_CHANGED" });
    expect(await t.db.select().from(signedScores)).toHaveLength(0);
  });

  it("signs a grade A to C score with no limit or no tenor never: 422 SCORE_NOT_SIGNABLE", async () => {
    for (const patch of [{ limit: 0 }, { termWeeks: 0 }]) {
      await t.reset();
      const applied = await enroll("sign-zero", LANCAR);
      await extracted(applied, LANCAR, ["bank", "qris"]);
      expect((await scores(applied)).status).toBe(201);
      await drainAll();
      const [row] = await t.admin.select().from(creditScores);
      await t.admin
        .update(creditScores)
        .set({ result: { ...(row?.result as object), ...patch } });

      const response = await sign(applied);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "SCORE_NOT_SIGNABLE" });
      expect(await t.db.select().from(signedScores)).toHaveLength(0);
    }
  });

  it("signs again with a new nonce once the signature nears its deadline", async () => {
    const applied = await enroll("sign-again", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    const first = await scores(applied);
    const body = (await first.json()) as { signed: boolean; limit: number };
    expect(body.signed).toBe(true);
    const old = await latestRow();

    // Still current an hour and a bit before its deadline, not within the hour.
    const later = fixedClock(
      NOW_MS + SCORE_TTL_S * 1000 - 2 * MIN_SCORE_LIFE_S * 1000,
    );
    expect(await signScore(direct(later), applied.applicationId)).toMatchObject(
      { digest: old.digest },
    );
    const nearExpiry = fixedClock(NOW_MS + (SCORE_TTL_S + 1) * 1000);
    expect(
      await hasCurrentSignedScore(t.db, nearExpiry, applied.applicationId),
    ).toBe(false);
    const fresh = await signScore(direct(nearExpiry), applied.applicationId);
    if (typeof fresh === "string") throw new Error(fresh);

    expect(fresh.score.nonce.toString()).not.toBe(old.nonce);
    expect(fresh.signature).not.toBe(old.signature);
    expect(await t.db.select().from(signedScores)).toHaveLength(2);
    expect((await storedSignedScore(t.db, applied.applicationId))?.digest).toBe(
      fresh.digest,
    );
    expect(
      await hasCurrentSignedScore(t.db, nearExpiry, applied.applicationId),
    ).toBe(true);
    // The very same call again changes nothing.
    expect(
      await signScore(direct(nearExpiry), applied.applicationId),
    ).toMatchObject({ digest: fresh.digest });
    expect(await t.db.select().from(signedScores)).toHaveLength(2);
    // The factory accepts the new digest and the old signature differs from it.
    await expectSignedOnChain(applied, ["bank", "qris"], body.limit);
    expect((await readScore(applied)).signed).toBe(true);
  });

  it("signs again when the attestations behind the signature changed", async () => {
    const applied = await enroll("sign-hash", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    expect(
      ((await (await scores(applied)).json()) as { signed: boolean }).signed,
    ).toBe(true);
    const old = await latestRow();
    expect(
      await hasCurrentSignedScore(
        t.db,
        fixedClock(NOW_MS),
        applied.applicationId,
      ),
    ).toBe(true);

    // A newer, confirmed bank attestation replaces the one the score covers.
    const [job] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "record"));
    await t.admin.insert(attestations).values({
      applicationId: applied.applicationId,
      kind: "bank",
      attestationId: `0x${"33".repeat(32)}`,
      commitment: `0x${"11".repeat(32)}`,
      saltEnc: "v1:x",
      periodEnd: NOW_S - 600,
      nullifier: `0x${"22".repeat(32)}`,
      relayerJobId: job?.id ?? "",
      recordedAt: new Date(NOW_MS),
      createdAt: new Date(Date.now() + 60_000),
    });

    expect(
      await hasCurrentSignedScore(
        t.db,
        fixedClock(NOW_MS),
        applied.applicationId,
      ),
    ).toBe(false);
    const fresh = await signScore(direct(), applied.applicationId);
    if (typeof fresh === "string") throw new Error(fresh);
    expect(fresh.score.attestationsHash).not.toBe(
      (old.score as Record<string, string>).attestationsHash,
    );
    expect(fresh.attestationIds).toContain(`0x${"33".repeat(32)}`);
    expect(fresh.score.nonce.toString()).not.toBe(old.nonce);
    expect(await t.db.select().from(signedScores)).toHaveLength(2);
    expect(
      await hasCurrentSignedScore(
        t.db,
        fixedClock(NOW_MS),
        applied.applicationId,
      ),
    ).toBe(true);
  });

  it("signs again over a new feature commitment once the features were extracted again", async () => {
    const applied = await enroll("sign-feature", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    expect(
      ((await (await scores(applied)).json()) as { signed: boolean }).signed,
    ).toBe(true);
    const old = await latestRow();

    await t.admin
      .update(extractedFeatures)
      .set({ outputHash: `0x${"44".repeat(32)}` });

    expect(
      await hasCurrentSignedScore(
        t.db,
        fixedClock(NOW_MS),
        applied.applicationId,
      ),
    ).toBe(false);
    const fresh = await signScore(direct(), applied.applicationId);
    if (typeof fresh === "string") throw new Error(fresh);
    expect(fresh.score.featureCommitment).not.toBe(
      (old.score as Record<string, string>).featureCommitment,
    );
    expect(fresh.score.nonce.toString()).not.toBe(old.nonce);
    expect(await t.db.select().from(signedScores)).toHaveLength(2);
    const versions = await t.db
      .select()
      .from(chainCommitments)
      .where(eq(chainCommitments.kind, "feature"))
      .orderBy(asc(chainCommitments.version));
    expect(versions.map((row) => row.version)).toEqual([1, 2]);
    expect(versions[1]?.commitment).toBe(fresh.score.featureCommitment);
    expect(
      await hasCurrentSignedScore(
        t.db,
        fixedClock(NOW_MS),
        applied.applicationId,
      ),
    ).toBe(true);
  });

  it("ends the deadline an hour before the earliest attestation expires on chain", async () => {
    const applied = await enroll("sign-cap", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    const rows = await t.db.select().from(attestations);
    const recorded = (kind: string): Date => {
      const hours = kind === "bank" ? 5 : 9;
      return new Date(
        (NOW_S - REGISTRY_ATTESTATION_TTL_S + hours * 3600) * 1000,
      );
    };
    for (const row of rows) {
      await t.admin
        .update(attestations)
        .set({ recordedAt: recorded(row.kind) })
        .where(eq(attestations.id, row.id));
    }

    const response = await scores(applied);
    expect(((await response.json()) as { signed: boolean }).signed).toBe(true);
    expect((await latestRow()).deadline.getTime()).toBe(
      (NOW_S + 4 * 3600) * 1000,
    );
  });

  it("does not sign when the attestations leave less than an hour", async () => {
    const applied = await enroll("sign-late", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    await drainAll();
    await t.admin.update(attestations).set({
      recordedAt: new Date((NOW_S - REGISTRY_ATTESTATION_TTL_S + 7_200) * 1000),
    });

    const response = await scores(applied);
    expect(((await response.json()) as { signed: boolean }).signed).toBe(false);
    expect((await sign(applied)).status).toBe(409);
    expect(await t.db.select().from(signedScores)).toHaveLength(0);
  });

  it("never signs grade D", async () => {
    // The second borrower of an account scores D (ACCOUNT_REUSED).
    const first = await enroll("sign-d-first", REUSED);
    await extracted(first, REUSED, ["bank", "qris"]);
    const second = await enroll("sign-d-second", REUSED);
    await extracted(second, REUSED, ["bank", "qris"]);
    await drainAll();

    const response = await scores(second);
    expect(response.status).toBe(201);
    const body = (await response.json()) as { grade: string; signed: boolean };
    expect(body).toMatchObject({ grade: "D", signed: false });
    const refused = await sign(second);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "GRADE_D" });
    expect(await t.db.select().from(signedScores)).toHaveLength(0);
  });

  it("answers 409 SCORE_REQUIRED on the sign route before any score exists", async () => {
    const applied = await enroll("sign-none", LANCAR);
    await extracted(applied, LANCAR, ["bank", "qris"]);
    const response = await sign(applied);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "SCORE_REQUIRED" });
  });
});
