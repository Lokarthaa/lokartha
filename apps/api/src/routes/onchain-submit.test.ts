import {
  attestationRegistryAbi,
  canonicalJson,
  generatePersona,
  type PersonaData,
  type PersonaId,
  type SourceKind,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  type Address,
  type Hex,
  hexToBytes,
  keccak256,
  sha256,
  stringToBytes,
} from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FixtureEkyc } from "../adapters/ekyc";
import { chainClients } from "../chain/clients";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import {
  applications,
  attestations,
  auditLog,
  borrowers,
  chainCommitments,
  relayerJobs,
  sourceProofs,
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
} from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { DEV_WITNESSES, signProof } from "../test/proofs";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

/** 2026-11-01T00:00Z: the day of the personas' application date. */
const NOW_MS = Date.UTC(2026, 10, 1);
const NOW_S = NOW_MS / 1000;
const DAY_S = 86_400;
const PNG = new Uint8Array(1024).fill(0);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const cashflow = {
  kind: "cashflow_scoring",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["bank", "qris", "payroll"],
    periodDays: 90,
    purpose: "Cashflow scoring for a loan application",
    retentionDays: 365,
  },
};
const credit = {
  kind: "credit_history_review",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["ideb"],
    periodDays: 90,
    purpose: "Credit history review for a loan application",
    retentionDays: 365,
  },
};

const LANCAR = "warung_qris_lancar";
const BERGAJI = "pekerja_informal_bergaji";

interface Applied {
  applicationId: string;
  applicationRef: string;
  applicantRef: string;
  did: string;
}

describe.skipIf(skip)("applications and attestations on chain", () => {
  let chain: TestChain;
  let chainConfig: ApiConfig["chain"];
  let t: TestApp;
  let clients: ReturnType<typeof chainClients>;
  let poolAddress: Address;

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
    await rpc("anvil_setTime", [NOW_S + 60]);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const response = await fetch(chain.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await response.json()) as {
      result?: unknown;
      error?: unknown;
    };
    if (body.error) throw new Error(`${method} failed`);
    return body.result;
  }

  /** A koperasi with a real pool and one borrower with both consents. */
  async function enroll(
    app: TestApp,
    slug: string,
    persona: string,
    withPool = true,
  ): Promise<Applied> {
    const koperasi = await seedKoperasi(app, slug);
    if (withPool) {
      poolAddress = (await seedPool(app, koperasi.koperasiId, chain))
        .poolAddress;
    }
    const did = `did:privy:${slug}-borrower`;
    await seedBorrowerMember(
      app,
      koperasi.koperasiId,
      koperasi.managerDid,
      did,
    );
    const kyc = new FormData();
    kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
    kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
    kyc.set("fixtureId", persona);
    kyc.set("koperasiId", koperasi.koperasiId);
    expect((await app.callForm(did, "POST", "/kyc", kyc)).status).toBe(201);
    for (const body of [cashflow, credit]) {
      const response = await app.call(did, "POST", "/consents", {
        ...body,
        koperasiId: koperasi.koperasiId,
      });
      expect(response.status).toBe(201);
    }
    const created = await app.call(did, "POST", "/applications", {
      koperasiId: koperasi.koperasiId,
      amount: 2_000_000,
      tenorWeeks: 8,
      purpose: "stok barang",
    });
    expect(created.status).toBe(201);
    const application = (await created.json()) as {
      id: string;
      applicationRef: string;
    };
    const [borrower] = await app.db.select().from(borrowers);
    if (!borrower) throw new Error("no borrower");
    return {
      applicationId: application.id,
      applicationRef: application.applicationRef,
      applicantRef: borrower.applicantRef,
      did,
    };
  }

  async function sendProof(
    app: TestApp,
    applied: Applied,
    persona: PersonaData,
    kind: SourceKind,
    timestampS = NOW_S - 60,
    payload?: unknown,
  ): Promise<Response> {
    const proof = await signProof(
      persona,
      kind,
      {
        applicationRef: applied.applicationRef,
        applicantRef: applied.applicantRef,
      },
      { timestampS, ...(payload === undefined ? {} : { payload }) },
    );
    return app.call(
      applied.did,
      "POST",
      `/applications/${applied.applicationId}/proofs`,
      { proof },
    );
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

  const jobsOf = (kind: string) =>
    t.db.select().from(relayerJobs).where(eq(relayerJobs.kind, kind));

  describe("the application", () => {
    it("is Submitted on chain after the drain, with the commitments it was queued with", async () => {
      const applied = await enroll(t, "chain-submit", LANCAR);
      const [job] = await jobsOf("submit");
      expect(job?.status).toBe("queued");

      await drainAll();

      const loanId = loanIdOf(applied.applicationRef);
      const pool = await clients.public.readContract({
        address: poolAddress,
        abi: (await import("@lokartha/shared")).koperasiPoolAbi,
        functionName: "getLoan",
        args: [loanId],
      });
      // LoanStatus.Submitted
      expect(pool.status).toBe(1);
      const stored = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.applicationId, applied.applicationId));
      const byKind = Object.fromEntries(
        stored.map((c) => [c.kind, c.commitment]),
      );
      expect(pool.applicationCommitment).toBe(byKind.application);
      expect(pool.consentCommitment).toBe(byKind.consent);

      const [after] = await t.db
        .select()
        .from(applications)
        .where(eq(applications.id, applied.applicationId));
      expect(after?.status).toBe("submitted");
      const audits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "application.onchain_submitted"));
      expect(audits).toHaveLength(1);
      expect(audits[0]?.objectId).toBe(applied.applicationId);
      expect((await jobsOf("submit"))[0]?.status).toBe("confirmed");
    });
  });

  const extract = (applied: Applied): Promise<Response> =>
    t.call(
      applied.did,
      "POST",
      `/applications/${applied.applicationId}/features`,
    );

  describe("attestations", () => {
    it("queues none at intake; features queue one per kind used, none for iDeb", async () => {
      const lancar = generatePersona(LANCAR);
      const applied = await enroll(t, "chain-attest", LANCAR);
      for (const kind of ["bank", "qris", "ideb"] as const) {
        expect((await sendProof(t, applied, lancar, kind)).status).toBe(201);
      }
      expect(await jobsOf("record")).toHaveLength(0);
      expect(await t.db.select().from(attestations)).toHaveLength(0);

      expect((await extract(applied)).status).toBe(201);

      const rows = await t.db.select().from(attestations);
      expect(rows.map((row) => row.kind).sort()).toEqual(["bank", "qris"]);
      const records = await jobsOf("record");
      expect(records).toHaveLength(2);
      // The attestor's own account sends them, apart from the relayer's nonces.
      expect(records.every((job) => job.sender === "attestor")).toBe(true);
      expect(rows.every((row) => row.attestationId === null)).toBe(true);
      expect(rows.every((row) => row.saltEnc.startsWith("v1:"))).toBe(true);

      await drainAll();

      const loanId = loanIdOf(applied.applicationRef);
      const confirmed = await t.db.select().from(attestations);
      expect(confirmed).toHaveLength(2);
      for (const row of confirmed) {
        expect(row.attestationId).toBe(row.nullifier);
        // The evidence ends on 2026-10-31, so its period ends at 00:00 UTC on
        // 2026-11-01, which is the test clock: attested as ending five minutes before it.
        expect(row.periodEnd).toBe(NOW_S - 300);
        expect(
          await clients.public.readContract({
            address: chain.deployments.attestationRegistry,
            abi: attestationRegistryAbi,
            functionName: "isValidFor",
            args: [row.attestationId as Hex, loanId],
          }),
        ).toBe(true);
      }
      const audits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "attestation.recorded"));
      expect(audits).toHaveLength(2);
    });

    it("names the claims used: the same evidence reuses its rows, new evidence adds one", async () => {
      const lancar = generatePersona(LANCAR);
      const applied = await enroll(t, "chain-again", LANCAR);
      await sendProof(t, applied, lancar, "bank");
      expect((await extract(applied)).status).toBe(201);
      const first = await t.db.select().from(attestations);
      expect(first).toHaveLength(1);

      expect((await extract(applied)).status).toBe(201);
      const again = await t.db.select().from(attestations);
      expect(again.map((row) => row.id)).toEqual(first.map((row) => row.id));
      expect(await jobsOf("record")).toHaveLength(1);

      // A QRIS proof adds its own attestation; the bank one is unchanged.
      await sendProof(t, applied, lancar, "qris");
      expect((await extract(applied)).status).toBe(201);
      const withQris = await t.db.select().from(attestations);
      expect(withQris.map((row) => row.kind).sort()).toEqual(["bank", "qris"]);
      expect(withQris.find((row) => row.kind === "bank")?.id).toBe(
        first[0]?.id,
      );
    });

    it("records a payroll attestation with the first day after the last slip month", async () => {
      const bergaji = generatePersona(BERGAJI);
      const applied = await enroll(t, "chain-payroll", BERGAJI);
      for (const kind of ["bank", "payroll"] as const) {
        expect((await sendProof(t, applied, bergaji, kind)).status).toBe(201);
      }
      expect((await extract(applied)).status).toBe(201);
      await drainAll();
      const rows = await t.db.select().from(attestations);
      const payroll = rows.find((row) => row.kind === "payroll");
      const slips =
        bergaji.payroll?.slips.map((slip) => slip.month).sort() ?? [];
      expect(slips.at(-1)).toBe("2026-10");
      expect(payroll?.periodEnd).toBe(NOW_S - 300);
      expect(rows.every((row) => row.attestationId === row.nullifier)).toBe(
        true,
      );
    });

    it("queues a new job for an attestation whose job reverted, and it confirms", async () => {
      const applied = await enroll(t, "chain-retry", LANCAR);
      await sendProof(t, applied, generatePersona(LANCAR), "bank");
      expect((await extract(applied)).status).toBe(201);
      const [first] = await jobsOf("record");
      if (!first) throw new Error("no job");
      // The registry refused it (its signature had expired, say).
      await t.admin
        .update(relayerJobs)
        .set({ status: "reverted", lastError: "DeadlineExpired" })
        .where(eq(relayerJobs.id, first.id));

      expect((await extract(applied)).status).toBe(201);

      const jobs = await jobsOf("record");
      expect(jobs).toHaveLength(2);
      const retry = jobs.find((job) => job.id !== first.id);
      expect(retry?.idempotencyKey).toBe(`${first.idempotencyKey}:1`);
      const [row] = await t.db.select().from(attestations);
      expect(row?.relayerJobId).toBe(retry?.id);
      // Once its job is live, asking again changes nothing.
      expect((await extract(applied)).status).toBe(201);
      expect(await jobsOf("record")).toHaveLength(2);

      await drainAll();
      const [after] = await t.db.select().from(attestations);
      expect(after?.attestationId).toBe(after?.nullifier);
      expect(
        (await jobsOf("record")).find((job) => job.id === retry?.id)?.status,
      ).toBe("confirmed");
    });

    it("takes evidence that ended three weeks before (the registry's window is 45 days)", async () => {
      const lancar = generatePersona(LANCAR);
      const applied = await enroll(t, "chain-old", LANCAR);
      const older = {
        ...lancar.statement,
        periodEnd: "2026-10-12",
        transactions: lancar.statement.transactions.filter(
          (tx) => tx.date <= "2026-10-12",
        ),
      };
      expect(
        (await sendProof(t, applied, lancar, "bank", NOW_S - 60, older)).status,
      ).toBe(201);
      expect((await extract(applied)).status).toBe(201);
      await drainAll();
      const [row] = await t.db.select().from(attestations);
      // 2026-10-13 00:00 UTC, 19 days before the chain's clock.
      expect(row?.periodEnd).toBe(NOW_S - 19 * DAY_S);
      expect(row?.attestationId).toBe(row?.nullifier);
    });
  });

  describe("privacy", () => {
    const words = (hex: Hex): string[] => {
      const bytes = hexToBytes(hex);
      const out: string[] = [];
      for (let i = 0; i + 32 <= bytes.length; i += 32) {
        out.push(`0x${Buffer.from(bytes.subarray(i, i + 32)).toString("hex")}`);
      }
      return out;
    };

    /**
     * Everything the submit and record jobs put on chain: each 32-byte word of
     * the calldata (after its selector), each log topic and data word, and the
     * same bytes joined in one lower-case hex string for substring checks.
     */
    async function onChain(): Promise<{ seen: Set<string>; blob: string }> {
      const jobs = [...(await jobsOf("submit")), ...(await jobsOf("record"))];
      const seen = new Set<string>();
      let blob = "";
      for (const job of jobs) {
        expect(job.status).toBe("confirmed");
        const hash = job.txHash as Hex;
        const transaction = await clients.public.getTransaction({ hash });
        const receipt = await clients.public.getTransactionReceipt({ hash });
        for (const word of words(`0x${transaction.input.slice(10)}`)) {
          seen.add(word);
        }
        blob += transaction.input.slice(2);
        for (const log of receipt.logs) {
          for (const topic of log.topics) {
            seen.add(topic as string);
            blob += topic.slice(2);
          }
          for (const word of words(log.data)) seen.add(word);
          blob += log.data.slice(2);
        }
      }
      return { seen, blob: blob.toLowerCase() };
    }

    /** The application with `kinds` of proofs, assessed and drained, leaks none of what identifies the applicant. */
    async function expectNothingLeaks(
      slug: string,
      fixtureId: string,
      kinds: SourceKind[],
    ): Promise<void> {
      const persona = generatePersona(fixtureId as PersonaId);
      const applied = await enroll(t, slug, fixtureId);
      for (const kind of kinds) {
        expect((await sendProof(t, applied, persona, kind)).status).toBe(201);
      }
      expect((await extract(applied)).status).toBe(201);
      await drainAll();
      const { seen, blob } = await onChain();
      expect((await jobsOf("record")).length).toBe(kinds.length);

      const identity = await new FixtureEkyc().verify({ fixtureId });
      if (!identity) throw new Error("persona has no identity");
      const proofs = await t.db.select().from(sourceProofs);
      // What the attestations were computed from: the claims of each kind,
      // the preimage of its commitment and the one of its keyed nullifier.
      const attestationPreimages = proofs.flatMap((proof) => [
        canonicalJson({
          kind: proof.kind,
          claimIdentifiers: [proof.claimIdentifier],
        }),
        `attest:${proof.kind}:${proof.claimIdentifier}`,
      ]);
      const secrets = [
        identity.name,
        identity.nik,
        persona.statement.accountFingerprint,
        persona.statement.accountHolderName,
        applied.applicantRef,
        "stok barang",
        ...(persona.qris ? [persona.qris.merchantName] : []),
        ...(persona.payroll ? [persona.payroll.employerName] : []),
        ...proofs.map((proof) => proof.claimIdentifier),
        ...attestationPreimages,
      ];
      const forbidden = new Map<string, string>();
      for (const secret of secrets) {
        const bytes = stringToBytes(secret);
        forbidden.set(keccak256(bytes), `keccak256(${secret.slice(0, 12)})`);
        forbidden.set(sha256(bytes), `sha256(${secret.slice(0, 12)})`);
        // A value that already is a bytes32 must not appear as it is either.
        if (/^0x[0-9a-fA-F]{64}$/.test(secret)) {
          forbidden.set(secret.toLowerCase(), `raw ${secret.slice(0, 12)}`);
        }
      }
      // The unsalted hash of each stored preimage (application, consent).
      const committed = await t.db.select().from(chainCommitments);
      expect(committed.map((row) => row.kind).sort()).toEqual([
        "application",
        "consent",
      ]);
      for (const row of committed) {
        forbidden.set(row.preimageHash, `preimage hash of ${row.kind}`);
      }
      for (const [hash, label] of forbidden) {
        expect(seen.has(hash), `${label} is a 32-byte word on chain`).toBe(
          false,
        );
        expect(
          blob.includes(hash.slice(2)),
          `${label} is in the bytes on chain`,
        ).toBe(false);
      }

      // The collection can see what is allowed there: the loan id and the keyed nullifiers.
      const loanId = loanIdOf(applied.applicationRef);
      expect(seen.has(loanId)).toBe(true);
      const nullifiers = (await t.db.select().from(attestations)).map(
        (row) => row.nullifier,
      );
      expect(nullifiers).toHaveLength(kinds.length);
      for (const nullifier of nullifiers) {
        expect(blob.includes(nullifier.slice(2))).toBe(true);
      }
    }

    it("puts nothing on chain that derives from the applicant, for a bank and QRIS application", async () => {
      await expectNothingLeaks("chain-privacy-qris", LANCAR, ["bank", "qris"]);
    });

    it("puts nothing on chain that derives from the applicant, for a bank and payroll application", async () => {
      await expectNothingLeaks("chain-privacy-payroll", BERGAJI, [
        "bank",
        "payroll",
      ]);
    });
  });
});
