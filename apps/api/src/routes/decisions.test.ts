import {
  canonicalJson,
  generatePersona,
  koperasiPoolAbi,
  mockIdrxAbi,
  type PersonaId,
  type SourceKind,
  toUnits,
} from "@lokartha/shared";
import { asc, desc, eq, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  stringToBytes,
  zeroHash,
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
  creditReviews,
  decisions,
  fieldVisits,
  relayerJobs,
  signedApprovals,
  signedScores,
} from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { registerJobHandlers } from "../relayer/register";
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

const LANCAR = "warung_qris_lancar";
const REASON = "Arus kas stabil dan hasil kunjungan baik";
const OVERRIDE_REASON = "Pemohon pelanggan lama dengan riwayat lunas";
const SINGLE_APPROVAL_LIMIT = 10_000_000;
const DEFAULT_CASH = 500_000_000;

/** The contract's `LoanStatus` values the tests read. */
const CHAIN_STATUS = {
  Submitted: 1,
  UnderReview: 2,
  Approved: 3,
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
  managerDid: string;
  managerKey: Hex;
  supervisorDid: string;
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

interface DecidedBody extends PreparedBody {
  decisionId: string;
  requiredSigners: string[];
}

interface DecisionView {
  decision: {
    id: string;
    kind: string;
    principal: number;
    termWeeks: number;
    status: string;
    reason: string | null;
    overrideReason: string | null;
    jobId: string | null;
  };
  fieldVisitFlags: string[];
  signatures: Record<
    "officer" | "manager",
    { signed: boolean; expiresAt: string | null }
  >;
  requiredSigners: string[];
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe.skipIf(skip)("decisions", () => {
  let chain: TestChain;
  let chainConfig: ApiConfig["chain"];
  let t: TestApp;
  let clients: ReturnType<typeof chainClients>;
  let photoCounter = 0;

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

  /** Idle cash for the pool, as a confirmed bank deposit would leave it. */
  async function fund(pool: Address, rupiah: number, ref: string) {
    const hash = await clients.wallets.bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToPool",
      args: [
        pool,
        toUnits(rupiah),
        0,
        keccak256(stringToBytes(`deposit:${ref}`)),
        zeroHash,
      ],
    });
    await clients.public.waitForTransactionReceipt({ hash });
  }

  /**
   * A koperasi with a funded pool whose officer and manager wallets the test
   * holds the keys of, and one borrower with an application submitted and
   * confirmed on chain.
   */
  async function enroll(slug: string, cash = DEFAULT_CASH): Promise<Applied> {
    const koperasi = await seedKoperasi(t, slug);
    const officerKey = generatePrivateKey();
    const managerKey = generatePrivateKey();
    await bindTestWallet(t, koperasi.officerDid, officerKey);
    await bindTestWallet(t, koperasi.managerDid, managerKey);
    const { poolAddress, governanceAddress } = await seedPool(
      t,
      koperasi.koperasiId,
      chain,
    );
    await fund(poolAddress, cash, slug);
    const did = `did:privy:${slug}-borrower`;
    await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
    const kyc = new FormData();
    kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
    kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
    kyc.set("fixtureId", LANCAR);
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
    const application = await json<{ id: string; applicationRef: string }>(
      created,
    );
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
      managerDid: koperasi.managerDid,
      managerKey,
      supervisorDid: koperasi.supervisorDid,
      pool: poolAddress,
      governance: governanceAddress,
    };
    await drainAll();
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
    expect(await drainRaw()).toMatchObject({
      reverted: 0,
      failed: 0,
      needsReconcile: 0,
      retried: 0,
    });
  }

  async function loanOf(applied: Applied) {
    return clients.public.readContract({
      address: applied.pool,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [loanIdOf(applied.applicationRef)],
    });
  }

  async function dbStatus(applied: Applied): Promise<string | undefined> {
    const [row] = await t.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applied.applicationId));
    return row?.status;
  }

  const appPath = (applied: Applied, rest: string): string =>
    `/applications/${applied.applicationId}${rest}`;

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

  /** Prepare, sign with the officer's wallet and send: the pool call of `action`. */
  async function officerApproves(
    applied: Applied,
    action: string,
    body?: unknown,
  ): Promise<Response> {
    const prepared = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}/prepare`),
      body,
    );
    expect(prepared.status).toBe(200);
    const ready = await json<PreparedBody>(prepared);
    return t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}`),
      {
        nonce: ready.nonce,
        signature: await signWith(applied.officerKey, ready),
      },
    );
  }

  async function prove(
    applied: Applied,
    persona: ReturnType<typeof generatePersona>,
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
      appPath(applied, "/proofs"),
      { proof },
    );
    expect(response.status).toBe(201);
  }

  /** The persona's proofs of `kinds`, its features, and a signed score; returns the recommended limit. */
  async function scored(
    applied: Applied,
    kinds: SourceKind[] = ["bank", "qris"],
  ): Promise<number> {
    const persona = generatePersona(LANCAR as PersonaId);
    for (const kind of kinds) await prove(applied, persona, kind);
    const features = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/features"),
    );
    expect(features.status).toBe(201);
    await drainAll();
    const score = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/scores"),
    );
    expect(score.status).toBe(201);
    const body = await json<{ signed: boolean; limit: number }>(score);
    expect(body.signed).toBe(true);
    return body.limit;
  }

  /** A signed credit review and one field visit, as the officer makes them. */
  async function observed(applied: Applied): Promise<void> {
    const review = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/credit-review"),
      {
        note: "Riwayat kredit diperiksa",
        overrideReason: "Laporan iDeb belum tersedia, dinilai manual",
      },
    );
    expect(review.status).toBe(201);
    const rating = { rating: 4, note: "Baik" };
    photoCounter += 1;
    const visit = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/field-visits"),
      {
        form: {
          character: rating,
          capacity: rating,
          capital: rating,
          collateral: rating,
          condition: rating,
        },
        photo: {
          source: "camera",
          capturedAt: new Date(NOW_MS - 60_000).toISOString(),
          sha256: photoCounter.toString(16).padStart(64, "0"),
        },
        lat: -6.175392,
        lng: 106.827153,
        accuracyM: 10,
      },
    );
    expect(visit.status).toBe(201);
  }

  async function startReview(applied: Applied): Promise<void> {
    expect((await officerApproves(applied, "StartReview")).status).toBe(202);
    await drainAll();
    expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.UnderReview);
  }

  /** An application under review with a signed score, a credit review and a field visit. */
  async function ready(
    slug: string,
    cash = DEFAULT_CASH,
  ): Promise<{ applied: Applied; limit: number }> {
    const applied = await enroll(slug, cash);
    const limit = await scored(applied);
    await startReview(applied);
    await observed(applied);
    return { applied, limit };
  }

  const body = (
    principal: number,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    kind: "approve",
    principal,
    termWeeks: 8,
    reason: REASON,
    ...extra,
  });

  const decide = (
    applied: Applied,
    payload: unknown,
    did: string = applied.officerDid,
  ): Promise<Response> =>
    t.call(did, "POST", appPath(applied, "/decision"), payload);

  async function decided(
    applied: Applied,
    principal: number,
    extra: Record<string, unknown> = {},
  ): Promise<DecidedBody> {
    const response = await decide(applied, body(principal, extra));
    expect(response.status).toBe(201);
    return json<DecidedBody>(response);
  }

  const sendSignature = async (
    applied: Applied,
    did: string,
    key: Hex,
    prepared: PreparedBody,
  ): Promise<Response> =>
    t.call(did, "POST", appPath(applied, "/approvals/Approve"), {
      nonce: prepared.nonce,
      signature: await signWith(key, prepared),
    });

  /** The manager asks for the typed data of the same decision, under a nonce of their own. */
  async function managerPrepares(applied: Applied): Promise<PreparedBody> {
    const response = await t.call(
      applied.managerDid,
      "POST",
      appPath(applied, "/approvals/Approve/prepare"),
    );
    expect(response.status).toBe(200);
    return json<PreparedBody>(response);
  }

  const readDecision = (
    applied: Applied,
    did: string = applied.officerDid,
  ): Promise<Response> => t.call(did, "GET", appPath(applied, "/decision"));

  const approveJobs = () =>
    t.db.select().from(relayerJobs).where(eq(relayerJobs.kind, "approve"));

  /** A principal the recommendation covers, within the single-approval limit. */
  const within = (limit: number): number =>
    Math.max(2_000_000, Math.floor(Math.min(limit, 5_000_000) / 1_000) * 1_000);

  describe("below the single-approval limit", () => {
    it("records the decision, takes the officer's signature and approves on chain", async () => {
      const { applied, limit } = await ready("dec-ok");
      const principal = within(limit);
      expect(principal).toBeLessThanOrEqual(limit);
      const response = await decide(applied, body(principal));
      expect(response.status).toBe(201);
      const created = await json<DecidedBody>(response);
      expect(created.requiredSigners).toEqual(["officer"]);
      expect(created.summary).toBe(
        `Setujui pinjaman Rp${principal.toLocaleString("id-ID")} untuk 8 minggu (grade A, rekomendasi Rp${limit.toLocaleString("id-ID")}). Catatan kunjungan: lokasi usaha belum tercatat`,
      );
      expect(created.summary).not.toMatch(/wallet|token|gas|blockchain/i);
      expect(Number(created.deadline)).toBe(NOW_S + 15 * 60);

      // The decision row names the exact commitment and signed score it binds.
      const [row] = await t.db.select().from(decisions);
      const [commitment] = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.id, row?.commitmentId ?? ""));
      const [signed] = await t.db.select().from(signedScores);
      expect(row).toMatchObject({
        id: created.decisionId,
        applicationId: applied.applicationId,
        kind: "approve",
        principal,
        termWeeks: 8,
        reasonHash: sha256Hex(REASON),
        overrideReason: null,
        decidedBy: await t.userId(applied.officerDid),
        signedScoreId: signed?.id,
        managerRequired: false,
        status: "open",
        relayerJobId: null,
      });
      // The reason is kept encrypted next to its hash, and staff read it back.
      expect(row?.reasonEnc).toMatch(/^v1:/);
      expect(row?.reasonEnc).not.toContain(REASON);
      expect(commitment).toMatchObject({ kind: "decision" });
      expect(commitment?.preimageHash).toBe(
        keccak256(
          stringToBytes(
            canonicalJson({
              kind: "approve",
              principal,
              termWeeks: 8,
              reasonHash: sha256Hex(REASON),
            }),
          ),
        ),
      );
      // The typed data binds principal, term, commitment and the score digest.
      expect(created.typedData.message).toMatchObject({
        pool: applied.pool,
        action: 1,
        subject: loanIdOf(applied.applicationRef),
        paramsHash: keccak256(
          encodeAbiParameters(
            [
              { type: "uint256" },
              { type: "uint8" },
              { type: "bytes32" },
              { type: "bytes32" },
            ],
            [
              toUnits(principal),
              8,
              commitment?.commitment as Hex,
              signed?.digest as Hex,
            ],
          ),
        ),
      });

      expect(await approveJobs()).toHaveLength(0);
      const read = await json<DecisionView>(await readDecision(applied));
      expect(read.decision.reason).toBe(REASON);
      // The field visit of the flow had no business location to measure against.
      expect(read.fieldVisitFlags).toEqual(["NO_BUSINESS_LOCATION"]);
      expect(read.signatures).toEqual({
        officer: { signed: false, expiresAt: null },
        manager: { signed: false, expiresAt: null },
      });

      const sent = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        created,
      );
      expect(sent.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(sent);
      const [job] = await approveJobs();
      expect(job).toMatchObject({
        id: jobId,
        status: "queued",
        sender: "relayer",
        idempotencyKey: `approve:${created.decisionId}`,
        applicationId: applied.applicationId,
      });
      // Queued, not done: the status moves when the pool confirms.
      expect(await dbStatus(applied)).toBe("under_review");
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.UnderReview);
      const queued = await json<DecisionView>(await readDecision(applied));
      expect(queued).toMatchObject({
        decision: { status: "open", jobId },
        signatures: {
          officer: {
            signed: true,
            expiresAt: new Date(Number(created.deadline) * 1000).toISOString(),
          },
          manager: { signed: false, expiresAt: null },
        },
        requiredSigners: ["officer"],
      });

      await drainAll();
      const loan = await loanOf(applied);
      expect(loan.status).toBe(CHAIN_STATUS.Approved);
      expect(loan.principal).toBe(toUnits(principal));
      expect(loan.termWeeks).toBe(8);
      expect(loan.decisionCommitment).toBe(commitment?.commitment);
      expect(await dbStatus(applied)).toBe("approved");
      const done = await json<DecisionView>(await readDecision(applied));
      expect(done.decision.status).toBe("submitted");
      const [signature] = await t.db
        .select()
        .from(signedApprovals)
        .where(eq(signedApprovals.action, "Approve"));
      expect(signature).toMatchObject({
        decisionId: created.decisionId,
        signerRole: "officer",
        consumedByJobId: jobId,
        paramsHash: created.typedData.message.paramsHash,
      });
      const audited = await t.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.objectId, applied.applicationId));
      expect(audited.map((entry) => entry.action)).toEqual(
        expect.arrayContaining([
          "decision.recorded",
          "approval.signed",
          "decision.submitted",
          "application.approved",
        ]),
      );
      // The jobs endpoint shows the confirmed job to the officer.
      const status = await t.call(
        applied.officerDid,
        "GET",
        `/relayer-jobs/${jobId}`,
      );
      expect(await json(status)).toMatchObject({
        status: "confirmed",
        kind: "approve",
      });
    });

    it("lets an approved loan be cancelled, on chain and in the database", async () => {
      const { applied, limit } = await ready("dec-cancel");
      const created = await decided(applied, within(limit));
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            created,
          )
        ).status,
      ).toBe(202);
      await drainAll();
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.Approved);

      expect((await officerApproves(applied, "Cancel")).status).toBe(202);
      await drainAll();
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.Cancelled);
      expect(await dbStatus(applied)).toBe("cancelled");
    });
  });

  describe("above the single-approval limit", () => {
    it("waits for the manager: no job, the manager missing, then approved", async () => {
      const { applied, limit } = await ready("dec-manager");
      const principal = SINGLE_APPROVAL_LIMIT + 1_000_000;
      expect(principal).toBeLessThanOrEqual(limit);
      const created = await decided(applied, principal);
      expect(created.requiredSigners).toEqual(["officer", "manager"]);

      const first = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        created,
      );
      expect(first.status).toBe(202);
      expect(await json(first)).toEqual({ pending: ["manager"] });
      expect(await approveJobs()).toHaveLength(0);
      const view = await json<DecisionView>(await readDecision(applied));
      expect(view).toMatchObject({
        decision: { status: "open", jobId: null },
        signatures: {
          officer: {
            signed: true,
            expiresAt: new Date((NOW_S + 15 * 60) * 1000).toISOString(),
          },
          manager: { signed: false, expiresAt: null },
        },
        requiredSigners: ["officer", "manager"],
      });
      await drainAll();
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.UnderReview);

      // The manager gets typed data over the same params hash, under their own nonce.
      const managers = await managerPrepares(applied);
      expect(managers.typedData.message.paramsHash).toBe(
        created.typedData.message.paramsHash,
      );
      expect(managers.nonce).not.toBe(created.nonce);
      expect(managers.summary).toBe(created.summary);
      const second = await sendSignature(
        applied,
        applied.managerDid,
        applied.managerKey,
        managers,
      );
      expect(second.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(second);
      const signatures = await t.db
        .select()
        .from(signedApprovals)
        .where(eq(signedApprovals.action, "Approve"))
        .orderBy(asc(signedApprovals.createdAt));
      expect(signatures.map((row) => row.consumedByJobId)).toEqual([
        jobId,
        jobId,
      ]);
      await drainAll();
      const loan = await loanOf(applied);
      expect(loan.status).toBe(CHAIN_STATUS.Approved);
      expect(loan.principal).toBe(toUnits(principal));
      expect(await dbStatus(applied)).toBe("approved");
      expect(
        (await json<DecisionView>(await readDecision(applied))).signatures,
      ).toMatchObject({
        officer: { signed: true },
        manager: { signed: true },
      });
    });

    it("refuses a second signature of a role, and a manager's below the limit", async () => {
      const { applied, limit } = await ready("dec-roles");
      const created = await decided(applied, within(limit));
      // A manager is not needed below the limit.
      const prepared = await t.call(
        applied.managerDid,
        "POST",
        appPath(applied, "/approvals/Approve/prepare"),
      );
      expect(prepared.status).toBe(422);
      expect(await json(prepared)).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });

      const big = await decided(applied, SINGLE_APPROVAL_LIMIT + 500_000);
      expect(big.decisionId).not.toBe(created.decisionId);
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            big,
          )
        ).status,
      ).toBe(202);
      // The officer has signed this decision: nothing more to sign as one.
      const again = await t.call(
        applied.officerDid,
        "POST",
        appPath(applied, "/approvals/Approve/prepare"),
      );
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "APPROVAL_USED" });
    });

    it.each([
      [299, true],
      [301, false],
    ] as const)(
      "counts an officer signature with %i seconds left as run out: %s",
      async (secondsLeft, runOut) => {
        const { applied } = await ready(`dec-margin-${secondsLeft}`);
        const created = await decided(
          applied,
          SINGLE_APPROVAL_LIMIT + 1_000_000,
        );
        expect(
          (
            await sendSignature(
              applied,
              applied.officerDid,
              applied.officerKey,
              created,
            )
          ).status,
        ).toBe(202);
        await t.admin
          .update(signedApprovals)
          .set({ deadline: new Date(NOW_MS + secondsLeft * 1000) })
          .where(eq(signedApprovals.action, "Approve"));
        const view = await json<DecisionView>(await readDecision(applied));
        expect(view.signatures.officer.signed).toBe(!runOut);

        const late = await sendSignature(
          applied,
          applied.managerDid,
          applied.managerKey,
          await managerPrepares(applied),
        );
        expect(late.status).toBe(202);
        const body = await json<{ jobId?: string; pending?: string[] }>(late);
        if (runOut) {
          // The officer is asked again; nothing is queued with a signature that may expire in flight.
          expect(body).toEqual({ pending: ["officer"] });
          expect(await approveJobs()).toHaveLength(0);
        } else {
          expect(body.jobId).toBeTypeOf("string");
          expect(await approveJobs()).toHaveLength(1);
        }
      },
    );

    it("keeps a late signer's signature, and asks the one that ran out to sign again", async () => {
      const { applied } = await ready("dec-late");
      const created = await decided(applied, SINGLE_APPROVAL_LIMIT + 1_000_000);
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            created,
          )
        ).status,
      ).toBe(202);
      // The officer's signature runs out before the manager signs.
      await t.admin
        .update(signedApprovals)
        .set({ deadline: new Date(NOW_MS - 1_000) })
        .where(eq(signedApprovals.action, "Approve"));
      const stale = await json<DecisionView>(await readDecision(applied));
      expect(stale.signatures.officer.signed).toBe(false);

      const managers = await managerPrepares(applied);
      const late = await sendSignature(
        applied,
        applied.managerDid,
        applied.managerKey,
        managers,
      );
      expect(late.status).toBe(202);
      expect(await json(late)).toEqual({ pending: ["officer"] });
      expect(await approveJobs()).toHaveLength(0);
      const waiting = await json<DecisionView>(await readDecision(applied));
      expect(waiting.signatures.manager.signed).toBe(true);
      expect(waiting.signatures.officer.signed).toBe(false);

      // The officer signs again: the manager's signature is still there.
      const again = await t.call(
        applied.officerDid,
        "POST",
        appPath(applied, "/approvals/Approve/prepare"),
      );
      expect(again.status).toBe(200);
      const fresh = await json<PreparedBody>(again);
      expect(fresh.nonce).not.toBe(created.nonce);
      expect(fresh.typedData.message.paramsHash).toBe(
        created.typedData.message.paramsHash,
      );
      const second = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        fresh,
      );
      expect(second.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(second);
      const rows = await t.db
        .select()
        .from(signedApprovals)
        .where(eq(signedApprovals.action, "Approve"))
        .orderBy(asc(signedApprovals.createdAt));
      expect(
        rows.map((row) => [
          row.signerRole,
          row.supersededAt !== null,
          row.consumedByJobId,
        ]),
      ).toEqual([
        ["officer", true, null],
        ["manager", false, jobId],
        ["officer", false, jobId],
      ]);
      await drainAll();
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.Approved);
      expect(await dbStatus(applied)).toBe("approved");
    });

    it("does not give a job to a decision whose job slot is no longer free", async () => {
      const { applied, limit } = await ready("dec-guard");
      const created = await decided(applied, within(limit));
      // The guarded update finds no row to carry the job, as when the decision
      // was replaced by another transaction after it was read.
      await t.admin.execute(
        sql`create function skip_job() returns trigger as $$ begin return null; end $$ language plpgsql`,
      );
      await t.admin.execute(
        sql`create trigger skip_job before update of relayer_job_id on decisions for each row execute function skip_job()`,
      );
      try {
        const response = await sendSignature(
          applied,
          applied.officerDid,
          applied.officerKey,
          created,
        );
        expect(response.status).toBe(409);
        expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
      } finally {
        await t.admin.execute(sql`drop trigger skip_job on decisions`);
        await t.admin.execute(sql`drop function skip_job()`);
      }
      // Nothing was kept: no job, no signature, and the signature is still unused.
      expect(await approveJobs()).toHaveLength(0);
      expect(
        await t.db
          .select()
          .from(signedApprovals)
          .where(eq(signedApprovals.action, "Approve")),
      ).toHaveLength(0);
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            created,
          )
        ).status,
      ).toBe(202);
    });
  });

  describe("bounds", () => {
    it("keeps to 120% of the recommendation, and asks a reason above 100%", async () => {
      const { applied, limit } = await ready("dec-override");
      const over = (percent: number): number =>
        Math.floor((limit * percent) / 100 / 1_000) * 1_000;
      // 121% is beyond what the pool allows.
      const tooMuch = await decide(applied, body(over(121)));
      expect(tooMuch.status).toBe(422);
      expect(await json(tooMuch)).toEqual({ error: "DECISION_OUT_OF_BOUNDS" });
      // 115% needs the written reason.
      const bare = await decide(applied, body(over(115)));
      expect(bare.status).toBe(422);
      expect(await json(bare)).toEqual({ error: "OVERRIDE_REASON_REQUIRED" });
      const short = await decide(
        applied,
        body(over(115), { overrideReason: "terlalu pendek" }),
      );
      expect(short.status).toBe(422);
      expect(await json(short)).toEqual({ error: "OVERRIDE_REASON_REQUIRED" });
      expect(await t.db.select().from(decisions)).toHaveLength(0);

      const created = await decided(applied, over(115), {
        overrideReason: OVERRIDE_REASON,
      });
      expect(created.requiredSigners).toEqual(["officer", "manager"]);
      const [row] = await t.db.select().from(decisions);
      expect(row?.overrideReason).toBe(OVERRIDE_REASON);
      const [committed] = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.id, row?.commitmentId ?? ""));
      expect(committed?.preimageHash).toBe(
        keccak256(
          stringToBytes(
            canonicalJson({
              kind: "approve",
              principal: over(115),
              termWeeks: 8,
              reasonHash: sha256Hex(REASON),
              overrideReasonHash: sha256Hex(OVERRIDE_REASON),
            }),
          ),
        ),
      );
      // The limit itself is 120%, exactly: the pool takes it.
      const exact = Math.floor((limit * 120) / 100 / 1_000) * 1_000;
      expect(
        (
          await decide(
            applied,
            body(exact, { overrideReason: OVERRIDE_REASON }),
          )
        ).status,
      ).toBe(201);
    });

    it("sends an override to the chain with both signatures", async () => {
      const { applied, limit } = await ready("dec-override-chain");
      const principal = Math.floor((limit * 115) / 100 / 1_000) * 1_000;
      const created = await decided(applied, principal, {
        overrideReason: OVERRIDE_REASON,
      });
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            created,
          )
        ).status,
      ).toBe(202);
      const managers = await managerPrepares(applied);
      expect(
        (
          await sendSignature(
            applied,
            applied.managerDid,
            applied.managerKey,
            managers,
          )
        ).status,
      ).toBe(202);
      await drainAll();
      expect((await loanOf(applied)).principal).toBe(toUnits(principal));
      expect(await dbStatus(applied)).toBe("approved");
    });

    it("keeps the principal to Rp2 million to Rp25 million and the term to 2 to 12 weeks", async () => {
      const { applied } = await ready("dec-range");
      for (const payload of [
        body(1_999_000),
        body(25_001_000),
        body(0),
        body(-5_000_000),
        body(3_000_000, { termWeeks: 1 }),
        body(3_000_000, { termWeeks: 13 }),
      ]) {
        const response = await decide(applied, payload);
        expect(response.status, JSON.stringify(payload)).toBe(422);
        expect(await json(response)).toEqual({
          error: "DECISION_OUT_OF_BOUNDS",
        });
      }
      for (const termWeeks of [2, 12]) {
        expect(
          (await decide(applied, body(3_000_000, { termWeeks }))).status,
        ).toBe(201);
      }
    });

    it("keeps the principal to the pool's share of its value", async () => {
      // maxLoanBps is 20%: Rp10 million of cash lends Rp2 million at most.
      const { applied } = await ready("dec-pool-share", 10_000_000);
      const tooMuch = await decide(applied, body(2_001_000));
      expect(tooMuch.status).toBe(422);
      expect(await json(tooMuch)).toEqual({ error: "DECISION_OUT_OF_BOUNDS" });
      expect((await decide(applied, body(2_000_000))).status).toBe(201);
    });

    it("answers 400 for a malformed body", async () => {
      const { applied } = await ready("dec-body");
      const without = (key: string): Record<string, unknown> => {
        const { [key]: _omitted, ...rest } = body(3_000_000);
        return rest;
      };
      for (const [name, payload] of [
        ["no kind", without("kind")],
        ["reject kind", body(3_000_000, { kind: "reject" })],
        ["no principal", without("principal")],
        ["no term", without("termWeeks")],
        ["no reason", without("reason")],
        ["short reason", body(3_000_000, { reason: "ok" })],
        ["fractional principal", body(3_000_000.5)],
        ["string principal", body(3_000_000, { principal: "3000000" })],
        ["extra field", body(3_000_000, { extra: true })],
      ] as const) {
        expect((await decide(applied, payload)).status, name).toBe(400);
      }
      expect(await t.db.select().from(decisions)).toHaveLength(0);
    });
  });

  describe("what a decision needs", () => {
    it("answers 409 INVALID_STATUS outside review, and without a score, a review or a visit", async () => {
      const applied = await enroll("dec-gate");
      // Submitted, not under review.
      let response = await decide(applied, body(3_000_000));
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });

      await scored(applied);
      await startReview(applied);
      for (const step of ["review", "visit"] as const) {
        response = await decide(applied, body(3_000_000));
        expect(response.status, step).toBe(409);
        expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
        if (step === "review") {
          const review = await t.call(
            applied.officerDid,
            "POST",
            appPath(applied, "/credit-review"),
            { note: "Diperiksa", overrideReason: OVERRIDE_REASON },
          );
          expect(review.status).toBe(201);
        }
      }
      expect(await t.db.select().from(decisions)).toHaveLength(0);
      // Both steps done: the decision goes through.
      await t.admin.delete(creditReviews);
      await observed(applied);
      expect((await decide(applied, body(3_000_000))).status).toBe(201);
    });

    it("answers 409 INVALID_STATUS without a signed score", async () => {
      const { applied } = await ready("dec-unsigned");
      await t.admin.delete(decisions);
      await t.admin.update(signedScores).set({ supersededAt: new Date() });
      const response = await decide(applied, body(3_000_000));
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    });

    it("answers 422 GRADE_D for a score of grade D", async () => {
      const { applied } = await ready("dec-grade-d");
      await t.admin.execute(
        sql`update credit_scores set result = jsonb_set(result, '{grade}', '"D"')`,
      );
      const response = await decide(applied, body(3_000_000));
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({ error: "GRADE_D" });
      expect(await t.db.select().from(decisions)).toHaveLength(0);
    });

    it("does not count a review or a visit from before a reverification", async () => {
      const { applied } = await ready("dec-reverify");
      const open = await decided(applied, 3_000_000);
      expect(
        (
          await officerApproves(applied, "Reverify", {
            reason: "Bukti penghasilan perlu dilengkapi",
          })
        ).status,
      ).toBe(202);
      await drainAll();
      // The decision made for the old score is void.
      expect(
        (await json<DecisionView>(await readDecision(applied))).decision,
      ).toMatchObject({ id: open.decisionId, status: "superseded" });
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            open,
          )
        ).status,
      ).toBe(409);

      // A new score, still without a review or a visit of its own.
      expect(
        (await t.call(applied.did, "POST", appPath(applied, "/features")))
          .status,
      ).toBe(201);
      await drainAll();
      expect(
        (await t.call(applied.did, "POST", appPath(applied, "/scores"))).status,
      ).toBe(201);
      expect(await t.db.select().from(creditReviews)).toHaveLength(1);
      expect(await t.db.select().from(fieldVisits)).toHaveLength(1);
      const stale = await decide(applied, body(3_000_000));
      expect(stale.status).toBe(409);
      expect(await json(stale)).toEqual({ error: "INVALID_STATUS" });

      await observed(applied);
      expect((await decide(applied, body(3_000_000))).status).toBe(201);
    });
  });

  describe("a decision's life", () => {
    it("is replaced by the next decision, and only the new one can be signed", async () => {
      const { applied } = await ready("dec-replace");
      const first = await decided(applied, 3_000_000);
      const second = await decided(applied, 4_000_000);
      const rows = await t.db
        .select()
        .from(decisions)
        .orderBy(asc(decisions.createdAt));
      expect(rows.map((row) => [row.principal, row.status])).toEqual([
        [3_000_000, "superseded"],
        [4_000_000, "open"],
      ]);
      // The same decision again is a new one with the same commitment.
      const commitments = await t.db
        .select()
        .from(chainCommitments)
        .where(eq(chainCommitments.kind, "decision"));
      expect(commitments).toHaveLength(2);

      const old = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        first,
      );
      expect(old.status).toBe(409);
      expect(await json(old)).toEqual({ error: "INVALID_STATUS" });
      expect(await approveJobs()).toHaveLength(0);
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            second,
          )
        ).status,
      ).toBe(202);
      await drainAll();
      expect((await loanOf(applied)).principal).toBe(toUnits(4_000_000));
    });

    it("is replaced when the score is signed again, and the officer decides again", async () => {
      const { applied } = await ready("dec-resigned");
      const first = await decided(applied, 3_000_000);
      const [old] = await t.db.select().from(signedScores);
      // The score nears its deadline, so asking for it again signs a new one.
      await t.admin.execute(
        sql`update signed_scores set score = jsonb_set(score, '{deadline}', to_jsonb(${String(NOW_S + 1_800)}::text))`,
      );
      const again = await t.call(
        applied.did,
        "POST",
        appPath(applied, "/scores"),
      );
      expect(again.status).toBe(200);
      const signed = await t.db
        .select()
        .from(signedScores)
        .orderBy(desc(signedScores.createdAt));
      expect(signed).toHaveLength(2);
      expect(signed[1]?.id).toBe(old?.id);

      const view = await json<DecisionView>(await readDecision(applied));
      expect(view.decision).toMatchObject({
        id: first.decisionId,
        status: "superseded",
      });
      const stale = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        first,
      );
      expect(stale.status).toBe(409);
      expect(await json(stale)).toEqual({ error: "INVALID_STATUS" });
      expect(await approveJobs()).toHaveLength(0);

      // Deciding again binds the new score.
      const next = await decided(applied, 3_000_000);
      const [row] = await t.db
        .select()
        .from(decisions)
        .where(eq(decisions.id, next.decisionId));
      expect(row?.signedScoreId).toBe(signed[0]?.id);
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            next,
          )
        ).status,
      ).toBe(202);
      await drainAll();
      expect(await dbStatus(applied)).toBe("approved");
    });

    it("shows a job the pool refused through the jobs endpoint, and can be decided again", async () => {
      const { applied } = await ready("dec-revert");
      const created = await decided(applied, 3_000_000);
      // The score no longer matches what the scorer signed.
      const [stored] = await t.db.select().from(signedScores);
      const score = stored?.score as Record<string, string>;
      await t.admin.update(signedScores).set({
        score: {
          ...score,
          recommendedLimit: (
            BigInt(score.recommendedLimit ?? "0") + 1n
          ).toString(),
        },
      });
      const sent = await sendSignature(
        applied,
        applied.officerDid,
        applied.officerKey,
        created,
      );
      expect(sent.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(sent);

      expect(await drainRaw()).toMatchObject({ reverted: 1, failed: 0 });
      const status = await t.call(
        applied.officerDid,
        "GET",
        `/relayer-jobs/${jobId}`,
      );
      expect(status.status).toBe(200);
      const job = await json<{ status: string; lastError: string }>(status);
      expect(job.status).toBe("reverted");
      expect(job.lastError).toEqual(expect.any(String));
      expect(job.lastError).not.toBe("");
      expect(await dbStatus(applied)).toBe("under_review");
      expect((await loanOf(applied)).status).toBe(CHAIN_STATUS.UnderReview);
      expect(
        (await json<DecisionView>(await readDecision(applied))).decision,
      ).toMatchObject({ status: "open", jobId });

      // A job in flight holds the decision; a refused one lets go of it.
      expect((await decide(applied, body(3_000_000))).status).toBe(201);
      expect(
        (await json<DecisionView>(await readDecision(applied))).decision.id,
      ).not.toBe(created.decisionId);
    });

    it("holds the decision while its job is on the way", async () => {
      const { applied, limit } = await ready("dec-inflight");
      const created = await decided(applied, within(limit));
      expect(
        (
          await sendSignature(
            applied,
            applied.officerDid,
            applied.officerKey,
            created,
          )
        ).status,
      ).toBe(202);
      const response = await decide(applied, body(within(limit)));
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
      // No one signs a decision that already has its job.
      const prepare = await t.call(
        applied.managerDid,
        "POST",
        appPath(applied, "/approvals/Approve/prepare"),
      );
      expect(prepare.status).toBe(409);
      expect(await approveJobs()).toHaveLength(1);
    });
  });

  describe("who may", () => {
    it("lets only the officer decide, and the staff read", async () => {
      const { applied, limit } = await ready("dec-access");
      const other = await seedKoperasi(t, "dec-access-other");
      for (const did of [
        applied.did,
        applied.managerDid,
        applied.supervisorDid,
        other.officerDid,
        "did:privy:stranger",
      ]) {
        const response = await decide(applied, body(within(limit)), did);
        expect(response.status, did).toBe(404);
      }
      expect(await t.db.select().from(decisions)).toHaveLength(0);
      expect((await readDecision(applied)).status).toBe(404);
      await decided(applied, within(limit));
      for (const did of [
        applied.officerDid,
        applied.managerDid,
        applied.supervisorDid,
      ]) {
        expect((await readDecision(applied, did)).status, did).toBe(200);
      }
      for (const did of [applied.did, other.officerDid, "did:privy:stranger"]) {
        expect((await readDecision(applied, did)).status, did).toBe(404);
      }
      expect(
        (await t.call(null, "GET", appPath(applied, "/decision"))).status,
      ).toBe(401);
    });

    it("refuses a signature from another key", async () => {
      const { applied, limit } = await ready("dec-wrongkey");
      const created = await decided(applied, within(limit));
      const response = await sendSignature(
        applied,
        applied.officerDid,
        generatePrivateKey(),
        created,
      );
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await approveJobs()).toHaveLength(0);
      // The manager's key does not sign the officer's part.
      const asManager = await sendSignature(
        applied,
        applied.officerDid,
        applied.managerKey,
        created,
      );
      expect(asManager.status).toBe(422);
      expect(
        await t.db
          .select()
          .from(signedApprovals)
          .where(eq(signedApprovals.action, "Approve")),
      ).toHaveLength(0);
    });

    it("refuses the manager's approval without a decision", async () => {
      const { applied } = await ready("dec-nodecision");
      const response = await t.call(
        applied.managerDid,
        "POST",
        appPath(applied, "/approvals/Approve/prepare"),
      );
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    });
  });
});
