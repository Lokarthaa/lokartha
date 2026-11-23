import {
  generatePersona,
  koperasiPoolAbi,
  type PersonaId,
  poolGovernanceAbi,
  type SourceKind,
} from "@lokartha/shared";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  hashTypedData,
  keccak256,
  stringToBytes,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import { sha256Hex } from "../crypto";
import {
  applications,
  auditLog,
  borrowers,
  chainCommitments,
  creditScores,
  koperasiMembers,
  preparedApprovals,
  relayerJobs,
  signedApprovals,
  signedScores,
} from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { registerJobHandlers } from "../relayer/register";
import { hasCurrentSignedScore } from "../services/signed-score";
import {
  bindTestWallet,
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

const BERGAJI = "pekerja_informal_bergaji";
const REASON = "Bukti penghasilan perlu dilengkapi";

/** The contract's `LoanStatus` values the tests read. */
const CHAIN_STATUS = {
  Submitted: 1,
  UnderReview: 2,
  Rejected: 4,
  Cancelled: 5,
} as const;

interface Applied {
  applicationId: string;
  applicationRef: string;
  applicantRef: string;
  did: string;
  koperasiId: string;
  officerDid: string;
  officerKey: Hex;
  /** A second officer of the same pool, when enrolled with one. */
  colleagueDid?: string;
  colleagueKey?: Hex;
  managerDid: string;
  pool: Address;
  governance: Address;
}

interface PreparedBody {
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: {
      pool: Address;
      action: number;
      subject: Hex;
      paramsHash: Hex;
      nonce: string;
      deadline: string;
    };
  };
  summary: string;
  nonce: string;
  deadline: string;
}

describe.skipIf(skip)("koperasi approvals", () => {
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

  /**
   * A koperasi with a pool whose officer wallet the test holds the key of, and
   * one borrower with an application submitted and confirmed on chain.
   */
  async function enroll(slug: string, withColleague = false): Promise<Applied> {
    const koperasi = await seedKoperasi(t, slug, withColleague ? 1 : 0);
    const officerKey = generatePrivateKey();
    await bindTestWallet(t, koperasi.officerDid, officerKey);
    const colleagueDid = koperasi.extraOfficerDids[0];
    const colleagueKey = colleagueDid ? generatePrivateKey() : undefined;
    if (colleagueDid && colleagueKey) {
      await bindTestWallet(t, colleagueDid, colleagueKey);
    }
    const { poolAddress, governanceAddress } = await seedPool(
      t,
      koperasi.koperasiId,
      chain,
    );
    const did = `did:privy:${slug}-borrower`;
    await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
    const kyc = new FormData();
    kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
    kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
    kyc.set("fixtureId", BERGAJI);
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
      amount: 2_000_000,
      tenorWeeks: 8,
      purpose: "stok barang",
    });
    expect(created.status).toBe(201);
    const application = (await created.json()) as {
      id: string;
      applicationRef: string;
    };
    const [borrower] = await t.db
      .select()
      .from(borrowers)
      .where(eq(borrowers.koperasiId, koperasi.koperasiId));
    if (!borrower) throw new Error("no borrower");
    const applied: Applied = {
      applicationId: application.id,
      applicationRef: application.applicationRef,
      applicantRef: borrower.applicantRef,
      did,
      koperasiId: koperasi.koperasiId,
      officerDid: koperasi.officerDid,
      officerKey,
      ...(colleagueDid && colleagueKey ? { colleagueDid, colleagueKey } : {}),
      managerDid: koperasi.managerDid,
      pool: poolAddress,
      governance: governanceAddress,
    };
    await drainAll();
    expect(await chainStatus(applied)).toBe(CHAIN_STATUS.Submitted);
    return applied;
  }

  function drainRaw(): ReturnType<typeof drain> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, fixedClock(NOW_MS));
    return drain({
      db: t.db,
      clients,
      clock: fixedClock(NOW_MS),
      handlers,
      receiptPollMs: 50,
    });
  }

  async function drainAll(): Promise<void> {
    const result = await drainRaw();
    expect(result).toMatchObject({
      reverted: 0,
      failed: 0,
      needsReconcile: 0,
      retried: 0,
    });
  }

  async function chainStatus(applied: Applied): Promise<number> {
    const loan = await clients.public.readContract({
      address: applied.pool,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [loanIdOf(applied.applicationRef)],
    });
    return Number(loan.status);
  }

  async function dbStatus(applied: Applied): Promise<string | undefined> {
    const [row] = await t.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applied.applicationId));
    return row?.status;
  }

  const setStatus = (applied: Applied, status: string): Promise<unknown> =>
    t.admin
      .update(applications)
      .set({ status })
      .where(eq(applications.id, applied.applicationId));

  const path = (applied: Applied, action: string): string =>
    `/applications/${applied.applicationId}/approvals/${action}`;

  const prepare = (
    applied: Applied,
    action: string,
    body?: unknown,
    did: string = applied.officerDid,
  ): Promise<Response> =>
    t.call(did, "POST", `${path(applied, action)}/prepare`, body);

  async function prepared(
    applied: Applied,
    action: string,
    body?: unknown,
  ): Promise<PreparedBody> {
    const response = await prepare(applied, action, body);
    expect(response.status).toBe(200);
    return (await response.json()) as PreparedBody;
  }

  /** The wallet signs the typed data as the frontend would hand it over. */
  function signWith(key: Hex, body: PreparedBody): Promise<Hex> {
    const { domain, types, primaryType, message } = body.typedData;
    return privateKeyToAccount(key).signTypedData({
      domain,
      types,
      primaryType,
      message: {
        ...message,
        nonce: BigInt(message.nonce),
        deadline: BigInt(message.deadline),
      },
    });
  }

  const send = (
    applied: Applied,
    action: string,
    nonce: string,
    signature: string,
    did: string = applied.officerDid,
  ): Promise<Response> =>
    t.call(did, "POST", path(applied, action), { nonce, signature });

  /** Prepare, sign with the officer's wallet and send. */
  async function approve(
    applied: Applied,
    action: string,
    body?: unknown,
  ): Promise<Response> {
    const ready = await prepared(applied, action, body);
    return send(
      applied,
      action,
      ready.nonce,
      await signWith(applied.officerKey, ready),
    );
  }

  const jobsOf = (kind: string) =>
    t.db.select().from(relayerJobs).where(eq(relayerJobs.kind, kind));

  async function startReview(applied: Applied): Promise<void> {
    expect((await approve(applied, "StartReview")).status).toBe(202);
    await drainAll();
    expect(await chainStatus(applied)).toBe(CHAIN_STATUS.UnderReview);
  }

  describe("StartReview", () => {
    it("prepares typed data the pool's governance accepts, and moves the loan to review", async () => {
      const applied = await enroll("approve-start");
      const ready = await prepared(applied, "StartReview");

      expect(ready.typedData.domain).toEqual({
        name: "Lokartha Pool Governance",
        version: "1",
        chainId: chain.deployments.chainId,
        verifyingContract: applied.governance,
      });
      expect(ready.typedData.primaryType).toBe("Approval");
      expect(ready.typedData.message).toEqual({
        pool: applied.pool,
        action: 0,
        subject: loanIdOf(applied.applicationRef),
        paramsHash: `0x${"00".repeat(32)}`,
        nonce: ready.nonce,
        deadline: ready.deadline,
      });
      expect(BigInt(ready.nonce)).toBeGreaterThan(0n);
      expect(Number(ready.deadline)).toBe(NOW_S + 15 * 60);
      // The governance computes the very digest the typed data hashes to.
      const { message } = ready.typedData;
      expect(
        await clients.public.readContract({
          address: applied.governance,
          abi: poolGovernanceAbi,
          functionName: "approvalDigest",
          args: [
            message.action,
            message.subject,
            message.paramsHash,
            BigInt(message.nonce),
            BigInt(message.deadline),
          ],
        }),
      ).toBe(
        hashTypedData({
          ...ready.typedData,
          message: {
            ...message,
            nonce: BigInt(message.nonce),
            deadline: BigInt(message.deadline),
          },
        }),
      );

      expect(ready.summary).toBe(
        "Mulai meninjau pengajuan Rp2.000.000 untuk 8 minggu",
      );
      expect(ready.summary).not.toMatch(/wallet|token|gas|blockchain/i);

      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(response.status).toBe(202);
      const { jobId } = (await response.json()) as { jobId: string };
      // Queued, not done: the status moves when the pool confirms.
      expect(await dbStatus(applied)).toBe("submitted");
      expect(await chainStatus(applied)).toBe(CHAIN_STATUS.Submitted);
      const [job] = await jobsOf("startReview");
      expect(job).toMatchObject({
        id: jobId,
        status: "queued",
        sender: "relayer",
        idempotencyKey: `StartReview:${applied.applicationId}:${ready.nonce}`,
      });
      const [approval] = await t.db.select().from(signedApprovals);
      expect(approval).toMatchObject({
        applicationId: applied.applicationId,
        action: "StartReview",
        signerAddress: privateKeyToAccount(applied.officerKey).address,
        nonce: ready.nonce,
        paramsHash: ready.typedData.message.paramsHash,
        consumedByJobId: jobId,
      });

      await drainAll();
      expect(await chainStatus(applied)).toBe(CHAIN_STATUS.UnderReview);
      expect(await dbStatus(applied)).toBe("under_review");
      const audited = await t.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.objectId, applied.applicationId));
      expect(audited.map((row) => row.action)).toEqual(
        expect.arrayContaining([
          "approval.prepared",
          "approval.signed",
          "application.review_started",
        ]),
      );
    });

    it("answers a missing body and a stray reason: the actions without a reason take none", async () => {
      const applied = await enroll("approve-body");
      expect((await prepare(applied, "StartReview", {})).status).toBe(200);
      expect(
        (await prepare(applied, "StartReview", { reason: REASON })).status,
      ).toBe(400);
      expect((await prepare(applied, "StartReview", { other: 1 })).status).toBe(
        400,
      );
    });
  });

  describe("who may sign", () => {
    it("refuses a signature from another key, and queues nothing", async () => {
      const applied = await enroll("approve-wrongkey");
      const ready = await prepared(applied, "StartReview");
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(generatePrivateKey(), ready),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await jobsOf("startReview")).toHaveLength(0);
      expect(await t.db.select().from(signedApprovals)).toHaveLength(0);
      // The right key still works for the same prepared approval.
      const retry = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(retry.status).toBe(202);
    });

    it("refuses a signature over other values than were prepared", async () => {
      const applied = await enroll("approve-tamper");
      const ready = await prepared(applied, "StartReview");
      const tampered: PreparedBody = {
        ...ready,
        typedData: {
          ...ready.typedData,
          message: { ...ready.typedData.message, action: 2 },
        },
      };
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, tampered),
      );
      expect(response.status).toBe(422);
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses a malformed signature", async () => {
      const applied = await enroll("approve-garbage");
      const ready = await prepared(applied, "StartReview");
      for (const signature of ["0x1234", "nonsense", `0x${"11".repeat(65)}`]) {
        const response = await send(
          applied,
          "StartReview",
          ready.nonce,
          signature,
        );
        expect(response.status).toBe(422);
      }
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("never takes the address from the request body", async () => {
      const applied = await enroll("approve-address");
      const ready = await prepared(applied, "StartReview");
      const response = await t.call(
        applied.officerDid,
        "POST",
        path(applied, "StartReview"),
        {
          nonce: ready.nonce,
          signature: await signWith(applied.officerKey, ready),
          signer: privateKeyToAccount(generatePrivateKey()).address,
        },
      );
      expect(response.status).toBe(400);
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses an officer of another koperasi, with their own bound wallet", async () => {
      const applied = await enroll("approve-mine");
      const other = await enroll("approve-theirs");
      // Their officer is a real officer on their own pool.
      expect(
        (await prepare(applied, "StartReview", {}, other.officerDid)).status,
      ).toBe(404);
      const ready = await prepared(applied, "StartReview");
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(other.officerKey, ready),
        other.officerDid,
      );
      expect(response.status).toBe(404);
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses staff who are not officers, the borrower and strangers", async () => {
      const applied = await enroll("approve-roles");
      for (const did of [
        applied.managerDid,
        applied.did,
        "did:privy:stranger",
      ]) {
        expect((await prepare(applied, "StartReview", {}, did)).status).toBe(
          404,
        );
      }
      expect(
        (
          await t.call(
            null,
            "POST",
            `${path(applied, "StartReview")}/prepare`,
            {},
          )
        ).status,
      ).toBe(401);
    });

    it("refuses an officer who is the applicant", async () => {
      const applied = await enroll("approve-self");
      const officerId = await t.userId(applied.officerDid);
      await t.admin
        .update(borrowers)
        .set({ userId: officerId })
        .where(eq(borrowers.applicantRef, applied.applicantRef));
      expect((await prepare(applied, "StartReview", {})).status).toBe(404);
    });

    it("refuses the signature of another officer of the pool, not the wallet bound to the caller", async () => {
      const applied = await enroll("approve-colleague", true);
      if (!applied.colleagueKey) throw new Error("no colleague");
      const ready = await prepared(applied, "StartReview");
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.colleagueKey, ready),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await jobsOf("startReview")).toHaveLength(0);
      // The colleague is a real officer: signing for themselves works.
      const theirs = await prepare(
        applied,
        "StartReview",
        {},
        applied.colleagueDid,
      );
      const own = (await theirs.json()) as PreparedBody;
      expect(
        (
          await send(
            applied,
            "StartReview",
            own.nonce,
            await signWith(applied.colleagueKey, own),
            applied.colleagueDid,
          )
        ).status,
      ).toBe(202);
    });

    it("refuses a bound wallet that is not an Officer of the pool on chain", async () => {
      const applied = await enroll("approve-onchain");
      // An officer in the database whose wallet the pool never registered.
      const newcomerDid = "did:privy:approve-onchain-newcomer";
      const newcomerKey = generatePrivateKey();
      await bindTestWallet(t, newcomerDid, newcomerKey);
      await t.admin.insert(koperasiMembers).values({
        userId: await t.userId(newcomerDid),
        koperasiId: applied.koperasiId,
        role: "koperasi_officer",
        status: "active",
      });

      const ready = await (async () => {
        const response = await prepare(applied, "StartReview", {}, newcomerDid);
        expect(response.status).toBe(200);
        return (await response.json()) as PreparedBody;
      })();
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(newcomerKey, ready),
        newcomerDid,
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await jobsOf("startReview")).toHaveLength(0);
      expect(await t.db.select().from(signedApprovals)).toHaveLength(0);
    });
  });

  describe("replays and expiry", () => {
    it("refuses a nonce a second time and queues nothing more", async () => {
      const applied = await enroll("approve-replay");
      const ready = await prepared(applied, "StartReview");
      const signature = await signWith(applied.officerKey, ready);
      expect(
        (await send(applied, "StartReview", ready.nonce, signature)).status,
      ).toBe(202);
      const again = await send(applied, "StartReview", ready.nonce, signature);
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: "APPROVAL_USED" });
      expect(await jobsOf("startReview")).toHaveLength(1);
      expect(await t.db.select().from(signedApprovals)).toHaveLength(1);
    });

    it("refuses a nonce that was never prepared, or was prepared for another application", async () => {
      const applied = await enroll("approve-unknown");
      const ready = await prepared(applied, "StartReview");
      const signature = await signWith(applied.officerKey, ready);
      const unknown = await send(applied, "StartReview", "12345", signature);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: "NOT_FOUND" });
      // The nonce of a StartReview does not open a Reject.
      expect(
        (await send(applied, "Reject", ready.nonce, signature)).status,
      ).toBe(404);
      for (const nonce of ["-1", "abc", "1".repeat(79)]) {
        expect(
          (await send(applied, "StartReview", nonce, signature)).status,
        ).toBe(400);
      }
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses a prepared approval with under five minutes left, which the pool could find expired", async () => {
      const applied = await enroll("approve-nearly-expired");
      const ready = await prepared(applied, "StartReview");
      const signature = await signWith(applied.officerKey, ready);
      const send301 = async (secondsLeft: number): Promise<Response> => {
        await t.admin
          .update(preparedApprovals)
          .set({ deadline: new Date(NOW_MS + secondsLeft * 1000) });
        return send(applied, "StartReview", ready.nonce, signature);
      };
      const nearly = await send301(299);
      expect(nearly.status).toBe(409);
      expect(await nearly.json()).toEqual({ error: "APPROVAL_EXPIRED" });
      // Five minutes and a second is past the gate (the stored deadline no
      // longer matches what was signed, so the signature is what fails now).
      const enough = await send301(301);
      expect(enough.status).toBe(422);
      expect(await enough.json()).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses a prepared approval past its deadline", async () => {
      const applied = await enroll("approve-expired");
      const ready = await prepared(applied, "StartReview");
      await t.admin
        .update(preparedApprovals)
        .set({ deadline: new Date(NOW_MS - 1000) });
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "APPROVAL_EXPIRED" });
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("refuses another officer's prepared approval", async () => {
      const applied = await enroll("approve-theirs-nonce");
      const second = "did:privy:approve-theirs-nonce-officer2";
      const secondKey = generatePrivateKey();
      await bindTestWallet(t, second, secondKey);
      await t.admin.insert(koperasiMembers).values({
        userId: await t.userId(second),
        koperasiId: applied.koperasiId,
        role: "koperasi_officer",
        status: "active",
      });
      const ready = await prepared(applied, "StartReview");
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(secondKey, ready),
        second,
      );
      expect(response.status).toBe(404);
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("lets only one of several concurrent requests with one signature through", async () => {
      const applied = await enroll("approve-race");
      const ready = await prepared(applied, "StartReview");
      const signature = await signWith(applied.officerKey, ready);
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          send(applied, "StartReview", ready.nonce, signature),
        ),
      );
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([202, 409, 409, 409]);
      for (const response of responses.filter((r) => r.status === 409)) {
        expect(await response.json()).toEqual({ error: "APPROVAL_USED" });
      }
      expect(await jobsOf("startReview")).toHaveLength(1);
      expect(await t.db.select().from(signedApprovals)).toHaveLength(1);
    });

    it("refuses the signature once the officer is no longer active staff", async () => {
      const applied = await enroll("approve-pending");
      const ready = await prepared(applied, "StartReview");
      await t.admin
        .update(koperasiMembers)
        .set({ status: "pending" })
        .where(eq(koperasiMembers.role, "koperasi_officer"));
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(response.status).toBe(404);
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("hands out the same preparation again until it is used, and writes one commitment", async () => {
      const applied = await enroll("approve-reuse");
      const first = await prepared(applied, "Reject", { reason: REASON });
      const again = await prepared(applied, "Reject", { reason: REASON });
      expect(again.nonce).toBe(first.nonce);
      expect(again.typedData).toEqual(first.typedData);
      expect(await t.db.select().from(preparedApprovals)).toHaveLength(1);
      const decisions = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.kind, "decision"));
      expect(decisions).toHaveLength(1);
      // Another reason is another preparation; a used one is not handed out again.
      const other = await prepared(applied, "Reject", {
        reason: "Alasan lain yang berbeda",
      });
      expect(other.nonce).not.toBe(first.nonce);
      const start = await prepared(applied, "StartReview");
      expect((await prepared(applied, "StartReview")).nonce).toBe(start.nonce);
      await send(
        applied,
        "StartReview",
        start.nonce,
        await signWith(applied.officerKey, start),
      );
      await drainAll();
      const reject = await prepared(applied, "Reject", { reason: REASON });
      expect(reject.nonce).toBe(first.nonce);
    });

    it("issues a new nonce when the open preparation has under five minutes left", async () => {
      const applied = await enroll("approve-reuse-margin");
      const first = await prepared(applied, "StartReview");
      const fourMinutes = new Date(NOW_MS + 4 * 60 * 1000);
      await t.admin.update(preparedApprovals).set({ deadline: fourMinutes });
      const again = await prepared(applied, "StartReview");
      expect(again.nonce).not.toBe(first.nonce);
      expect(Number(again.deadline)).toBe(NOW_S + 15 * 60);
      // Past the margin, the preparation is still handed out.
      await t.admin
        .update(preparedApprovals)
        .set({ deadline: new Date(NOW_MS + 6 * 60 * 1000) })
        .where(eq(preparedApprovals.nonce, again.nonce));
      expect((await prepared(applied, "StartReview")).nonce).toBe(again.nonce);
    });
  });

  describe("reverts the pool reports by name", () => {
    /** The officer's Reverify, signed and confirmed once; returns what was sent. */
    async function confirmedReverify(applied: Applied): Promise<{
      commitment: Hex;
      officer: {
        signer: Address;
        nonce: bigint;
        deadline: bigint;
        signature: Hex;
      };
    }> {
      await startReview(applied);
      const ready = await prepared(applied, "Reverify", { reason: REASON });
      const signature = await signWith(applied.officerKey, ready);
      expect(
        (await send(applied, "Reverify", ready.nonce, signature)).status,
      ).toBe(202);
      await drainAll();
      const [row] = await t.db
        .select()
        .from(preparedApprovals)
        .where(eq(preparedApprovals.nonce, ready.nonce));
      return {
        commitment: row?.commitment as Hex,
        officer: {
          signer: privateKeyToAccount(applied.officerKey).address,
          nonce: BigInt(ready.nonce),
          deadline: BigInt(ready.deadline),
          signature,
        },
      };
    }

    const requeue = (
      applied: Applied,
      key: string,
      commitment: Hex,
      officer: unknown,
    ): Promise<unknown> =>
      enqueue(t.db, {
        kind: "reverify",
        idempotencyKey: key,
        sender: "relayer",
        address: applied.pool,
        abi: "koperasiPool",
        functionName: "requestReverification",
        args: [loanIdOf(applied.applicationRef), commitment, officer],
        applicationId: applied.applicationId,
      });

    const lastJob = async () => {
      const [job] = await t.db
        .select()
        .from(relayerJobs)
        .orderBy(desc(relayerJobs.createdAt))
        .limit(1);
      return job;
    };

    it("ends a replayed approval as reverted with NonceAlreadyUsed", async () => {
      const applied = await enroll("approve-revert-nonce");
      const { commitment, officer } = await confirmedReverify(applied);
      await requeue(applied, "replay-1", commitment, officer);
      const result = await drainRaw();
      expect(result).toMatchObject({ reverted: 1, retried: 0, failed: 0 });
      expect(await lastJob()).toMatchObject({
        status: "reverted",
        lastError: "NonceAlreadyUsed",
      });
    });

    it("ends an approval past its deadline as reverted with DeadlineExpired", async () => {
      const applied = await enroll("approve-revert-deadline");
      const { commitment } = await confirmedReverify(applied);
      const ready = await prepared(applied, "Reverify", {
        reason: "Alasan lain yang berbeda",
      });
      const [row] = await t.db
        .select()
        .from(preparedApprovals)
        .where(eq(preparedApprovals.nonce, ready.nonce));
      expect(row?.commitment).not.toBe(commitment);
      // The officer's own, valid signature, over a deadline the chain has passed.
      const late: PreparedBody = {
        ...ready,
        typedData: {
          ...ready.typedData,
          message: { ...ready.typedData.message, deadline: String(NOW_S) },
        },
      };
      await requeue(applied, "late-1", row?.commitment as Hex, {
        signer: privateKeyToAccount(applied.officerKey).address,
        nonce: BigInt(ready.nonce),
        deadline: BigInt(NOW_S),
        signature: await signWith(applied.officerKey, late),
      });
      const result = await drainRaw();
      expect(result).toMatchObject({ reverted: 1, retried: 0, failed: 0 });
      expect(await lastJob()).toMatchObject({
        status: "reverted",
        lastError: "DeadlineExpired",
      });
    });

    it("names a signer the governance does not know, and a wrong signature", async () => {
      const applied = await enroll("approve-revert-signer");
      const { commitment, officer } = await confirmedReverify(applied);
      const stranger = privateKeyToAccount(generatePrivateKey()).address;
      const fresh = BigInt(`0x${"ab".repeat(31)}`);
      await requeue(applied, "stranger-1", commitment, {
        ...officer,
        signer: stranger,
        nonce: fresh,
      });
      expect(await drainRaw()).toMatchObject({ reverted: 1 });
      expect(await lastJob()).toMatchObject({
        lastError: "SignerNotRegistered",
      });

      await requeue(applied, "badsig-1", commitment, {
        ...officer,
        nonce: fresh + 1n,
      });
      expect(await drainRaw()).toMatchObject({ reverted: 1 });
      expect(await lastJob()).toMatchObject({ lastError: "InvalidSignature" });
    });
  });

  describe("status", () => {
    it("allows each action only from its statuses", async () => {
      const applied = await enroll("approve-status");
      const expectStatus = async (
        action: string,
        status: string,
        outcome: number,
        body?: unknown,
      ): Promise<void> => {
        await setStatus(applied, status);
        expect(
          (await prepare(applied, action, body)).status,
          `${action} from ${status}`,
        ).toBe(outcome);
      };
      const reason = { reason: REASON };
      await expectStatus("StartReview", "submitted", 200);
      await expectStatus("StartReview", "under_review", 409);
      await expectStatus("StartReview", "approved", 409);
      await expectStatus("Reject", "submitted", 200, reason);
      await expectStatus("Reject", "under_review", 200, reason);
      await expectStatus("Reject", "approved", 409, reason);
      await expectStatus("Reject", "rejected", 409, reason);
      await expectStatus("Reverify", "submitted", 409, reason);
      await expectStatus("Reverify", "under_review", 200, reason);
      await expectStatus("Reverify", "approved", 409, reason);
      await expectStatus("Cancel", "submitted", 409);
      await expectStatus("Cancel", "under_review", 409);
      await expectStatus("Cancel", "approved", 200);
      await expectStatus("Cancel", "cancelled", 409);
      await setStatus(applied, "submitted");
      const response = await prepare(applied, "Cancel");
      expect(await response.json()).toEqual({ error: "INVALID_STATUS" });
    });

    it("refuses at signing when the status moved on after the preparation", async () => {
      const applied = await enroll("approve-moved");
      const ready = await prepared(applied, "StartReview");
      await setStatus(applied, "under_review");
      const response = await send(
        applied,
        "StartReview",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "INVALID_STATUS" });
      expect(await jobsOf("startReview")).toHaveLength(0);
    });

    it("cancels an approved loan in plain words, and names an unknown action as missing", async () => {
      const applied = await enroll("approve-cancel");
      await setStatus(applied, "approved");
      const ready = await prepared(applied, "Cancel");
      expect(ready.summary).toBe(
        "Batalkan pengajuan Rp2.000.000 untuk 8 minggu yang sudah disetujui",
      );
      expect(ready.summary).not.toMatch(/wallet|token|gas|blockchain/i);
      expect(ready.typedData.message.action).toBe(4);
      expect((await prepare(applied, "approve", {})).status).toBe(404);
      expect((await prepare(applied, "nonsense", {})).status).toBe(404);
    });
  });

  describe("the written reason", () => {
    it.each(["Reject", "Reverify"] as const)(
      "is kept encrypted next to its hash for a %s",
      async (action) => {
        const applied = await enroll(`reason-enc-${action.toLowerCase()}`);
        // Both may start from a review in progress.
        await t.admin
          .update(applications)
          .set({ status: "under_review" })
          .where(eq(applications.id, applied.applicationId));
        await prepared(applied, action, { reason: REASON });
        const [row] = await t.db
          .select()
          .from(preparedApprovals)
          .where(
            and(
              eq(preparedApprovals.applicationId, applied.applicationId),
              eq(preparedApprovals.action, action),
            ),
          );
        expect(row?.reasonHash).toBe(sha256Hex(REASON));
        expect(row?.reasonEnc).toMatch(/^v1:/);
        expect(row?.reasonEnc).not.toContain(REASON);
        // Asking again hands out the same preparation: no second copy.
        await prepared(applied, action, { reason: REASON });
        expect(
          await t.db
            .select()
            .from(preparedApprovals)
            .where(
              and(
                eq(preparedApprovals.applicationId, applied.applicationId),
                eq(preparedApprovals.action, action),
              ),
            ),
        ).toHaveLength(1);
      },
    );
  });

  describe("Reject", () => {
    it("needs a written reason between 10 and 500 characters", async () => {
      const applied = await enroll("approve-reason");
      expect((await prepare(applied, "Reject")).status).toBe(400);
      expect((await prepare(applied, "Reject", {})).status).toBe(400);
      expect(
        (await prepare(applied, "Reject", { reason: "pendek" })).status,
      ).toBe(400);
      expect(
        (await prepare(applied, "Reject", { reason: "x".repeat(501) })).status,
      ).toBe(400);
      expect(
        (await prepare(applied, "Reject", { reason: "x".repeat(500) })).status,
      ).toBe(200);
    });

    it("rejects a loan in review, binding the committed reason", async () => {
      const applied = await enroll("approve-reject");
      await startReview(applied);

      const ready = await prepared(applied, "Reject", { reason: REASON });
      expect(ready.summary).toBe(
        `Tolak pengajuan Rp2.000.000 untuk 8 minggu, alasan: ${REASON}`,
      );
      expect(ready.typedData.message.action).toBe(2);
      const [decision] = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.kind, "decision"));
      expect(decision?.preimageHash).toBe(
        keccak256(
          stringToBytes(
            JSON.stringify({ kind: "reject", reasonHash: sha256Hex(REASON) }),
          ),
        ),
      );
      expect(ready.typedData.message.paramsHash).toBe(
        keccak256(
          encodeAbiParameters(
            [{ type: "bytes32" }],
            [decision?.commitment as Hex],
          ),
        ),
      );
      // Nothing on chain can be recomputed from the reason alone.
      expect(decision?.commitment).not.toBe(keccak256(stringToBytes(REASON)));

      const response = await send(
        applied,
        "Reject",
        ready.nonce,
        await signWith(applied.officerKey, ready),
      );
      expect(response.status).toBe(202);
      await drainAll();
      expect(await chainStatus(applied)).toBe(CHAIN_STATUS.Rejected);
      expect(await dbStatus(applied)).toBe("rejected");
      expect(await jobsOf("reject")).toMatchObject([{ status: "confirmed" }]);
    });

    it("rejects straight from submitted", async () => {
      const applied = await enroll("approve-reject-early");
      expect(
        (await approve(applied, "Reject", { reason: REASON })).status,
      ).toBe(202);
      await drainAll();
      expect(await chainStatus(applied)).toBe(CHAIN_STATUS.Rejected);
      expect(await dbStatus(applied)).toBe("rejected");
    });

    it("refuses a signature over another reason than the prepared one", async () => {
      const applied = await enroll("approve-reason-swap");
      const first = await prepared(applied, "Reject", { reason: REASON });
      const other = await prepared(applied, "Reject", {
        reason: "Alasan lain yang berbeda",
      });
      expect(other.typedData.message.paramsHash).not.toBe(
        first.typedData.message.paramsHash,
      );
      // The first nonce with the other reason's typed data never recovers to the officer.
      const swapped: PreparedBody = {
        ...first,
        typedData: {
          ...first.typedData,
          message: {
            ...first.typedData.message,
            paramsHash: other.typedData.message.paramsHash,
          },
        },
      };
      const response = await send(
        applied,
        "Reject",
        first.nonce,
        await signWith(applied.officerKey, swapped),
      );
      expect(response.status).toBe(422);
      expect(await jobsOf("reject")).toHaveLength(0);
      const versions = await t.db
        .select({ version: chainCommitments.version })
        .from(chainCommitments)
        .where(eq(chainCommitments.kind, "decision"))
        .orderBy(asc(chainCommitments.version));
      expect(versions.map((row) => row.version)).toEqual([1, 2]);
    });
  });

  describe("Reverify", () => {
    const proof = async (
      applied: Applied,
      personaId: string,
      kind: SourceKind,
    ): Promise<Response> =>
      t.call(
        applied.did,
        "POST",
        `/applications/${applied.applicationId}/proofs`,
        {
          proof: await signProof(
            generatePersona(personaId as PersonaId),
            kind,
            {
              applicationRef: applied.applicationRef,
              applicantRef: applied.applicantRef,
            },
            { timestampS: NOW_S - 60 },
          ),
        },
      );
    const features = (applied: Applied): Promise<Response> =>
      t.call(
        applied.did,
        "POST",
        `/applications/${applied.applicationId}/features`,
      );
    const scores = (applied: Applied): Promise<Response> =>
      t.call(
        applied.did,
        "POST",
        `/applications/${applied.applicationId}/scores`,
      );

    it("reopens proofs and features, and scores again with a new signature", async () => {
      const applied = await enroll("approve-reverify");
      expect((await proof(applied, BERGAJI, "bank")).status).toBe(201);
      expect((await features(applied)).status).toBe(201);
      await drainAll();
      const first = await scores(applied);
      expect(first.status).toBe(201);
      expect(((await first.json()) as { signed: boolean }).signed).toBe(true);
      await startReview(applied);
      // The score locks the features, as in M3b.
      const locked = await features(applied);
      expect(locked.status).toBe(409);
      expect(await locked.json()).toEqual({ error: "SCORE_LOCKED" });

      const ready = await prepared(applied, "Reverify", { reason: REASON });
      expect(ready.summary).toBe(
        `Minta verifikasi ulang bukti pengajuan Rp2.000.000 untuk 8 minggu, alasan: ${REASON}`,
      );
      expect(ready.summary).not.toMatch(/wallet|token|gas|blockchain/i);
      expect(ready.typedData.message.action).toBe(3);
      const [reason] = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.kind, "decision"));
      expect(reason?.preimageHash).toBe(
        keccak256(
          stringToBytes(
            JSON.stringify({ kind: "reverify", reasonHash: sha256Hex(REASON) }),
          ),
        ),
      );
      expect(
        (
          await send(
            applied,
            "Reverify",
            ready.nonce,
            await signWith(applied.officerKey, ready),
          )
        ).status,
      ).toBe(202);
      // Nothing changes until the pool confirms.
      expect((await features(applied)).status).toBe(409);
      await drainAll();

      // The status stays; the scores are superseded, not rewritten.
      expect(await chainStatus(applied)).toBe(CHAIN_STATUS.UnderReview);
      expect(await dbStatus(applied)).toBe("under_review");
      const oldScores = await t.db.select().from(creditScores);
      expect(oldScores).toHaveLength(1);
      expect(oldScores[0]?.supersededAt).not.toBeNull();
      const oldSigned = await t.db.select().from(signedScores);
      expect(oldSigned).toHaveLength(1);
      expect(oldSigned[0]?.supersededAt).not.toBeNull();
      expect(
        await hasCurrentSignedScore(
          t.db,
          fixedClock(NOW_MS),
          applied.applicationId,
        ),
      ).toBe(false);
      expect(
        (
          await t.call(
            applied.did,
            "GET",
            `/applications/${applied.applicationId}/scores`,
          )
        ).status,
      ).toBe(404);
      // Scoring waits for the features to be extracted again.
      const early = await scores(applied);
      expect(early.status).toBe(409);
      expect(await early.json()).toEqual({ error: "FEATURES_REQUIRED" });

      // Proofs are accepted again, and so are the features.
      expect((await proof(applied, BERGAJI, "payroll")).status).toBe(201);
      expect((await features(applied)).status).toBe(201);
      await drainAll();
      const second = await scores(applied);
      expect(second.status).toBe(201);
      expect(((await second.json()) as { signed: boolean }).signed).toBe(true);

      const allScores = await t.db
        .select()
        .from(creditScores)
        .orderBy(asc(creditScores.createdAt));
      expect(allScores.map((row) => row.supersededAt === null)).toEqual([
        false,
        true,
      ]);
      const allSigned = await t.db
        .select()
        .from(signedScores)
        .orderBy(desc(signedScores.createdAt));
      expect(allSigned).toHaveLength(2);
      expect(allSigned[0]?.supersededAt).toBeNull();
      expect(allSigned[0]?.digest).not.toBe(allSigned[1]?.digest);
      expect(
        await hasCurrentSignedScore(
          t.db,
          fixedClock(NOW_MS),
          applied.applicationId,
        ),
      ).toBe(true);
      // The new score is locked again, until the next reverification.
      expect((await features(applied)).status).toBe(409);
      const audited = await t.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.action, "application.reverification_requested"));
      expect(audited).toHaveLength(1);
    });

    it("can be requested again after the new score", async () => {
      const applied = await enroll("approve-reverify-twice");
      expect((await proof(applied, BERGAJI, "bank")).status).toBe(201);
      expect((await features(applied)).status).toBe(201);
      await drainAll();
      expect((await scores(applied)).status).toBe(201);
      await startReview(applied);
      for (const reason of [REASON, "Alasan kedua, bukti masih kurang"]) {
        expect((await approve(applied, "Reverify", { reason })).status).toBe(
          202,
        );
        await drainAll();
        expect(await dbStatus(applied)).toBe("under_review");
        expect((await features(applied)).status).toBe(201);
        await drainAll();
        expect((await scores(applied)).status).toBe(201);
      }
      expect(await jobsOf("reverify")).toHaveLength(2);
      const live = await t.db
        .select({ id: creditScores.id })
        .from(creditScores)
        .where(isNull(creditScores.supersededAt));
      expect(live).toHaveLength(1);
      expect(await t.db.select().from(creditScores)).toHaveLength(3);
    });
  });

  it("keeps each koperasi's approvals in its own domain", async () => {
    const applied = await enroll("approve-domain-a");
    const other = await enroll("approve-domain-b");
    const [a, b] = await Promise.all([
      prepared(applied, "StartReview"),
      prepared(other, "StartReview"),
    ]);
    expect(a.typedData.domain.verifyingContract).toBe(applied.governance);
    expect(b.typedData.domain.verifyingContract).toBe(other.governance);
    expect(applied.governance).not.toBe(other.governance);
    // The approval stored for one is no signature for the other.
    const wrong = await send(
      other,
      "StartReview",
      b.nonce,
      await signWith(applied.officerKey, b),
      other.officerDid,
    );
    expect(wrong.status).toBe(422);
  });
});
