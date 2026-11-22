import {
  attestationRegistryAbi,
  canonicalJson,
  generatePersona,
  type PersonaData,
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
  ADMIN_DID,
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
  ): Promise<Response> {
    const proof = await signProof(
      persona,
      kind,
      {
        applicationRef: applied.applicationRef,
        applicantRef: applied.applicantRef,
      },
      { timestampS },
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
    registerJobHandlers(handlers, chain.deployments);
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

  describe("attestations", () => {
    it("records a bank and a QRIS proof, valid for the loan, and none for iDeb", async () => {
      const lancar = generatePersona(LANCAR);
      const applied = await enroll(t, "chain-attest", LANCAR);
      for (const kind of ["bank", "qris", "ideb"] as const) {
        expect((await sendProof(t, applied, lancar, kind)).status).toBe(201);
      }
      // iDeb is accepted as a proof but is never put on chain.
      expect(await jobsOf("record")).toHaveLength(2);
      const rows = await t.db.select().from(attestations);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.attestationId === null)).toBe(true);
      expect(rows.every((row) => row.saltEnc.startsWith("v1:"))).toBe(true);
      const proofKinds = await t.db
        .select({ id: sourceProofs.id, kind: sourceProofs.kind })
        .from(sourceProofs);
      expect(proofKinds).toHaveLength(3);

      await drainAll();

      const loanId = loanIdOf(applied.applicationRef);
      const confirmed = await t.db.select().from(attestations);
      expect(confirmed).toHaveLength(2);
      for (const row of confirmed) {
        expect(row.attestationId).toBe(row.nullifier);
        // The statement ends on 2026-10-31: the period ends at 00:00 UTC the day after.
        expect(row.periodEnd).toBe(NOW_S);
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

    it("records a payroll proof with the first day after the last slip month", async () => {
      const bergaji = generatePersona(BERGAJI);
      const applied = await enroll(t, "chain-payroll", BERGAJI);
      expect((await sendProof(t, applied, bergaji, "payroll")).status).toBe(
        201,
      );
      await drainAll();
      const [row] = await t.db.select().from(attestations);
      const slips =
        bergaji.payroll?.slips.map((slip) => slip.month).sort() ?? [];
      expect(slips.at(-1)).toBe("2026-10");
      expect(row?.periodEnd).toBe(NOW_S);
      expect(row?.attestationId).toBe(row?.nullifier);
    });

    it("queues nothing for a period the registry would refuse, and says so in the audit log", async () => {
      // Eleven days later the statement's period ended 11 days ago: past the 7-day window.
      const late = await testApp(
        { devWitnesses: DEV_WITNESSES, chain: chainConfig },
        NOW_MS + 10 * DAY_S * 1000,
      );
      try {
        const applied = await enroll(late, "chain-late", LANCAR);
        const response = await sendProof(
          late,
          applied,
          generatePersona(LANCAR),
          "bank",
          NOW_S + 10 * DAY_S - 60,
        );
        expect(response.status).toBe(201);
        expect(await late.db.select().from(attestations)).toHaveLength(0);
        const jobs = await late.db.select().from(relayerJobs);
        expect(jobs.map((job) => job.kind)).toEqual(["submit"]);
        const skipped = await late.db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, "attestation.skipped"));
        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.meta).toMatchObject({
          reason: "PERIOD_OUT_OF_WINDOW",
        });
      } finally {
        await late.close();
      }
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

    it("puts nothing on chain that derives from the applicant's name, NIK, account, refs or claim", async () => {
      const lancar = generatePersona(LANCAR);
      const applied = await enroll(t, "chain-privacy", LANCAR);
      for (const kind of ["bank", "qris"] as const) {
        expect((await sendProof(t, applied, lancar, kind)).status).toBe(201);
      }
      await drainAll();

      // Everything the submit and record jobs put on chain: calldata, topics, data.
      const jobs = [...(await jobsOf("submit")), ...(await jobsOf("record"))];
      expect(jobs).toHaveLength(3);
      const seen = new Set<string>();
      let blob = "";
      for (const job of jobs) {
        expect(job.status).toBe("confirmed");
        const hash = job.txHash as Hex;
        const transaction = await clients.public.getTransaction({ hash });
        const receipt = await clients.public.getTransactionReceipt({ hash });
        // Calldata after its 4-byte selector, then each log's topics and data.
        const input = transaction.input;
        for (const word of words(`0x${input.slice(10)}`)) seen.add(word);
        blob += input.slice(2);
        for (const log of receipt.logs) {
          for (const topic of log.topics) {
            seen.add(topic as string);
            blob += topic.slice(2);
          }
          for (const word of words(log.data)) seen.add(word);
          blob += log.data.slice(2);
        }
      }
      blob = blob.toLowerCase();

      const identity = await new FixtureEkyc().verify({ fixtureId: LANCAR });
      if (!identity || !lancar.statement.accountFingerprint) {
        throw new Error("persona has no identity");
      }
      const [proofRow] = await t.db.select().from(sourceProofs);
      const claims = (await t.db.select().from(sourceProofs)).map(
        (row) => row.claimIdentifier,
      );
      expect(proofRow).toBeDefined();
      const secrets = [
        identity.name,
        identity.nik,
        lancar.statement.accountFingerprint,
        lancar.statement.accountHolderName,
        applied.applicantRef,
        ...claims,
        // The nullifier is HMAC(key, claimIdentifier): the claim is its preimage.
        ...claims.map((claim) => canonicalJson({ claimIdentifier: claim })),
        "stok barang",
      ];
      const forbidden = new Map<string, string>();
      for (const secret of secrets) {
        const bytes = stringToBytes(secret);
        forbidden.set(keccak256(bytes), `keccak256(${secret.slice(0, 8)}...)`);
        forbidden.set(sha256(bytes), `sha256(${secret.slice(0, 8)}...)`);
        // A value that already is a bytes32 must not appear as it is either.
        if (/^0x[0-9a-fA-F]{64}$/.test(secret)) {
          forbidden.set(secret.toLowerCase(), `raw ${secret.slice(0, 8)}...`);
        }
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

      // The check can see: the allowed values are in what was collected.
      expect(seen.has(loanIdOf(applied.applicationRef))).toBe(true);
      const nullifiers = (await t.db.select().from(attestations)).map(
        (row) => row.nullifier,
      );
      expect(nullifiers).toHaveLength(2);
      for (const nullifier of nullifiers)
        expect(seen.has(nullifier)).toBe(true);
      // ... and it flags a leak when there is one.
      expect(forbidden.has(keccak256(stringToBytes(identity.name)))).toBe(true);
      expect(blob.includes(loanIdOf(applied.applicationRef).slice(2))).toBe(
        true,
      );
      expect(ADMIN_DID).toBeTruthy();
    });
  });
});
