import {
  fromUnits,
  JobQueued,
  JobQueuedWhenSigned,
  koperasiPoolAbi,
  PreparedApproval,
  toUnits,
  WithdrawalCreated,
  WithdrawalDetail,
  WithdrawalDiscarded,
  WithdrawalList,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { type Hex, keccak256, stringToBytes } from "viem";
import { generatePrivateKey } from "viem/accounts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  auditLog,
  fiatAccounts,
  fiatLedger,
  koperasiMembers,
  notificationsOutbox,
  poolSignedApprovals,
  relayerJobs,
  withdrawals,
} from "../db/schema";
import { MockFiatBridge } from "../fiat/bridge";
import { assertLedgerConsistent } from "../fiat/ledger";
import { enqueue } from "../relayer/jobs";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { signPoolApproval } from "../services/pool-approvals";
import {
  executeDueWithdrawals,
  settleRevertedWithdrawals,
  settleStuckWithdrawal,
} from "../services/withdrawal-sweep";
import {
  signCancel,
  signWithdrawal,
  withdrawalApproval,
} from "../services/withdrawals";
import { ADMIN_DID, bindTestWallet } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  createLoanFlow,
  json,
  type LoanFlow,
  type PoolSetup,
  type PreparedBody,
} from "../test/loan-flow";
import { poolPauser } from "../test/pool-pause";
import { signRaw } from "../test/withdrawal-signing";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const CASH = 100_000_000;
const AMOUNT = 5_000_000;

interface Created {
  id: string;
  amount: number;
  status: string;
}

describe.skipIf(skip)("pool withdrawals", () => {
  let chain: TestChain;
  let flow: LoanFlow;
  let counter = 0;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain, { allowSimClock: true });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  // The days these tests advance move the chain's clock too: each test gets
  // the chain as it was.
  let snapshot: unknown;
  const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      flow.clients.public.request as unknown as (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });
  beforeEach(async () => {
    snapshot = await chainRpc("evm_snapshot", []);
    await flow.t.reset();
  });
  afterEach(async () => {
    await chainRpc("evm_revert", [snapshot]);
  });

  /** A funded pool: the cash is deposited through the routes, so the pool and the escrow ledger agree. */
  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`wd-${++counter}`);
    await flow.deposit(setup, CASH, `wd-cash-${counter}`);
    return setup;
  }

  const base = (s: PoolSetup): string =>
    `/koperasi/${s.koperasiId}/withdrawals`;
  const request = (s: PoolSetup, amount: unknown, did = s.managerDid) =>
    flow.t.call(did, "POST", base(s), { amount });
  const requested = async (s: PoolSetup, amount = AMOUNT): Promise<Created> => {
    const response = await request(s, amount);
    expect(response.status).toBe(201);
    WithdrawalCreated.parse(await response.clone().json());
    return json<Created>(response);
  };

  /** `did` prepares the action at `path` and signs it with `key`; returns the response of the signature. */
  async function approve(
    did: string,
    key: Hex,
    path: string,
  ): Promise<Response> {
    const prepared = await flow.t.call(did, "POST", `${path}/prepare`);
    expect(prepared.status).toBe(200);
    PreparedApproval.parse(await prepared.clone().json());
    const body = await json<PreparedBody>(prepared);
    const signed = await flow.t.call(did, "POST", `${path}/sign`, {
      nonce: body.nonce,
      signature: await signRaw(key, body),
    });
    if (signed.status === 202) {
      (path.endsWith("/cancel") ? JobQueued : JobQueuedWhenSigned).parse(
        await signed.clone().json(),
      );
    }
    return signed;
  }
  const signRequest = (
    s: PoolSetup,
    id: string,
    who: "manager" | "supervisor",
  ) =>
    approve(
      who === "manager" ? s.managerDid : s.supervisorDid,
      who === "manager" ? s.managerKey : s.supervisorKey,
      `${base(s)}/${id}`,
    );
  /** Requests and signs a withdrawal, and drains: it waits in the pool. */
  async function pending(s: PoolSetup, amount = AMOUNT): Promise<Created> {
    const created = await requested(s, amount);
    expect((await signRequest(s, created.id, "manager")).status).toBe(202);
    expect((await signRequest(s, created.id, "supervisor")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("pending");
    return created;
  }
  const cancel = (
    s: PoolSetup,
    id: string,
    who: "officer" | "manager" | "supervisor" = "officer",
  ) => approve(s[`${who}Did`], s[`${who}Key`], `${base(s)}/${id}/cancel`);

  async function row(id: string) {
    const [found] = await flow.t.db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.id, id));
    if (!found) throw new Error("no withdrawal");
    return found;
  }
  const statusOf = async (id: string): Promise<string> =>
    (await row(id)).status;

  const idleCash = async (s: PoolSetup): Promise<number> =>
    fromUnits(await flow.idleCash(s.pool));
  async function escrowOf(s: PoolSetup, kind: "koperasi_escrow" | "koperasi") {
    const [account] = await flow.t.db
      .select()
      .from(fiatAccounts)
      .where(
        and(
          eq(fiatAccounts.ownerKind, kind),
          eq(fiatAccounts.koperasiId, s.koperasiId),
        ),
      );
    return account?.balance;
  }
  async function noticesOf(s: PoolSetup, kind: string): Promise<number> {
    const rows = await flow.t.db
      .select()
      .from(notificationsOutbox)
      .where(
        and(
          eq(notificationsOutbox.koperasiId, s.koperasiId),
          eq(notificationsOutbox.kind, kind),
        ),
      );
    return rows.length;
  }
  /** A member of the koperasi with the manager's role in the database and a wallet, who is not a signer on chain. */
  async function secondManager(
    s: PoolSetup,
  ): Promise<{ did: string; key: Hex }> {
    const did = `did:privy:wd-second-manager-${counter}`;
    const key = generatePrivateKey();
    await bindTestWallet(flow.t, did, key);
    await flow.t.admin.insert(koperasiMembers).values({
      userId: await flow.t.userId(did),
      koperasiId: s.koperasiId,
      role: "koperasi_manager",
      status: "active",
    });
    return { did, key };
  }
  /** A call of the withdrawal's pool that is `reverted` with `error`, as the relayer would leave it. */
  async function revertedJob(
    s: PoolSetup,
    functionName: "executeWithdrawal" | "cancelWithdrawal",
    error: string,
  ) {
    const job = await enqueue(flow.t.db, {
      kind: functionName,
      idempotencyKey: `stub:${crypto.randomUUID()}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName,
      args:
        functionName === "executeWithdrawal"
          ? [keccak256(stringToBytes("x"))]
          : [
              keccak256(stringToBytes("x")),
              {
                signer: s.pool,
                nonce: 1n,
                deadline: 1n,
                signature: "0x00",
              },
            ],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: error })
      .where(eq(relayerJobs.id, job.id));
    return job;
  }
  /** The withdrawal is `executing`, and its execution reverted with `error`. */
  async function executionReverted(
    s: PoolSetup,
    id: string,
    error: string,
  ): Promise<void> {
    const job = await revertedJob(s, "executeWithdrawal", error);
    await flow.t.admin
      .update(withdrawals)
      .set({ status: "executing", executeJobId: job.id })
      .where(eq(withdrawals.id, id));
  }
  const sweep = () =>
    sweepDeadlines({
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
    });

  it("takes a withdrawal from request to payout, with the escrow following the pool", async () => {
    const s = await funded();
    expect(await escrowOf(s, "koperasi_escrow")).toBe(CASH);
    const created = await requested(s);
    expect(created).toMatchObject({ amount: AMOUNT, status: "signing" });
    const stored = await row(created.id);
    expect(stored.payoutRef).toBe(
      keccak256(stringToBytes(`withdraw:${created.id}`)),
    );

    // The manager signs; with one signature the pool call is not queued.
    const first = await signRequest(s, created.id, "manager");
    expect(first.status).toBe(202);
    expect(await json<{ jobId: string | null }>(first)).toEqual({
      jobId: null,
    });
    expect(await statusOf(created.id)).toBe("signing");
    const detail = await flow.t.call(
      s.officerDid,
      "GET",
      `${base(s)}/${created.id}`,
    );
    expect((await json<{ signing: unknown }>(detail)).signing).toEqual({
      manager: "signed",
      supervisor: "pending",
      cancel: "pending",
    });

    const second = await signRequest(s, created.id, "supervisor");
    expect(second.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(second);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "requestWithdrawal",
      sender: "relayer",
      functionName: "requestWithdrawal",
      idempotencyKey: `withdraw-req:${created.id}`,
      koperasiId: s.koperasiId,
    });
    const signatures = await flow.t.db
      .select()
      .from(poolSignedApprovals)
      .where(eq(poolSignedApprovals.subjectId, created.id));
    expect(signatures.map((x) => x.consumedByJobId)).toEqual([jobId, jobId]);
    const queued = await row(created.id);
    expect(queued).toMatchObject({ status: "requesting", requestJobId: jobId });
    // Nothing moved before the chain confirmed.
    expect(await idleCash(s)).toBe(CASH);

    await flow.drainAll();
    const waiting = await row(created.id);
    expect(waiting.status).toBe("pending");
    const onChain = await flow.clients.public.readContract({
      address: s.pool,
      abi: koperasiPoolAbi,
      functionName: "getWithdrawal",
      args: [waiting.payoutRef as Hex],
    });
    expect(onChain[0]).toBe(toUnits(AMOUNT));
    expect(onChain[1]).toBe(waiting.accountRef);
    expect(waiting.executableAt?.getTime()).toBe(Number(onChain[2]) * 1000);
    expect(Number(onChain[2])).toBeGreaterThan(0);
    expect(await idleCash(s)).toBe(CASH - AMOUNT);
    expect(await noticesOf(s, "withdrawal_requested")).toBe(3);

    // Before the delay is over the sweeper leaves it alone.
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    expect(await statusOf(created.id)).toBe("pending");

    await flow.advanceDays(2);
    const day = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
    expect(day.status).toBe(200);
    const executing = await row(created.id);
    expect(executing.status).toBe("executing");
    const [executeJob] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, executing.executeJobId ?? ""));
    expect(executeJob).toMatchObject({
      kind: "executeWithdrawal",
      idempotencyKey: `withdraw-exec:${created.id}`,
    });
    // Sweeping again queues nothing twice.
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });

    await flow.drainAll();
    const paid = await row(created.id);
    expect(paid.status).toBe("paid");
    const [burn] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, paid.burnJobId ?? ""));
    expect(burn).toMatchObject({
      kind: "burnFrom",
      sender: "bridge",
      status: "confirmed",
      idempotencyKey: `withdraw-burn:${created.id}`,
    });
    expect(((burn?.args ?? []) as unknown[])[3]).toBe(
      keccak256(stringToBytes(`withdraw-burn:${created.id}`)),
    );
    expect(await flow.tokenBalance(s.pool)).toBe(toUnits(CASH - AMOUNT));

    // The escrow follows the pool's idle cash, and the koperasi's account holds what was paid out.
    expect(await escrowOf(s, "koperasi_escrow")).toBe(await idleCash(s));
    expect(await escrowOf(s, "koperasi_escrow")).toBe(CASH - AMOUNT);
    expect(await escrowOf(s, "koperasi")).toBe(AMOUNT);
    const legs = (await flow.t.db.select().from(fiatLedger)).filter(
      (x) => x.kind === "withdrawal" || x.kind === "withdrawal_escrow",
    );
    expect(legs.map((x) => [x.kind, x.amount]).sort()).toEqual([
      ["withdrawal", AMOUNT],
      ["withdrawal_escrow", -AMOUNT],
    ]);
    expect(legs.every((x) => x.relayerJobId === paid.burnJobId)).toBe(true);
    await assertLedgerConsistent(flow.t.db);
    expect(await noticesOf(s, "withdrawal_paid")).toBe(3);

    // Every signer can read it.
    for (const did of [s.officerDid, s.managerDid, s.supervisorDid]) {
      const read = await flow.t.call(did, "GET", `${base(s)}/${created.id}`);
      expect(read.status).toBe(200);
      expect(WithdrawalDetail.parse(await read.clone().json())).toMatchObject({
        id: created.id,
        amount: AMOUNT,
        status: "paid",
        lastError: null,
        signing: { manager: "signed", supervisor: "signed", cancel: "pending" },
      });
    }
  });

  it("credits a withdrawal's burn once, and nothing else", async () => {
    const s = await funded();
    const created = await pending(s);
    await flow.advanceDays(2);
    await sweep();
    await flow.drainAll();
    const paid = await row(created.id);
    expect(paid.status).toBe("paid");
    const bridge = new MockFiatBridge(chain.deployments.mockIdrx);
    const credit = (jobId: string | null) =>
      flow.t.db.transaction((tx) =>
        bridge.creditWithdrawal(tx, jobId ?? crypto.randomUUID()),
      );

    // Crediting the same burn again returns its row and moves nothing.
    const before = await flow.t.db.select().from(fiatLedger);
    const again = await credit(paid.burnJobId);
    expect(again.kind).toBe("withdrawal");
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(
      before.length,
    );
    expect(await escrowOf(s, "koperasi")).toBe(AMOUNT);

    // Another job, even a confirmed one of the same pool, is no burn of a withdrawal.
    for (const jobId of [paid.requestJobId, paid.executeJobId, null]) {
      await expect(credit(jobId)).rejects.toMatchObject({
        status: 422,
        code: "NO_MATCHING_ONCHAIN_EVENT",
      });
    }
    // A burn whose arguments are not the withdrawal's own is refused.
    await flow.t.admin
      .update(relayerJobs)
      .set({ args: [s.pool, s.pool, "1", keccak256(stringToBytes("x"))] })
      .where(eq(relayerJobs.id, paid.burnJobId ?? ""));
    await expect(credit(paid.burnJobId)).rejects.toMatchObject({ status: 422 });
    await assertLedgerConsistent(flow.t.db);
  });

  it("refuses a malformed amount with 400 and one above the idle cash with 409", async () => {
    const s = await funded();
    for (const amount of [0, -5, 1.5, 2 ** 53, "5000000", null]) {
      const response = await request(s, amount);
      expect(response.status, String(amount)).toBe(400);
      expect(await json(response)).toEqual({ error: "INVALID_REQUEST" });
    }
    for (const amount of [CASH + 1, Number.MAX_SAFE_INTEGER]) {
      const response = await request(s, amount);
      expect(response.status, String(amount)).toBe(409);
      expect(await json(response)).toEqual({
        error: "WITHDRAWAL_EXCEEDS_IDLE_CASH",
      });
    }
    expect((await request(s, CASH)).status).toBe(201);
    expect(await flow.t.db.select().from(withdrawals)).toHaveLength(1);
  });

  it("refuses an amount the idle cash stopped covering before the request is queued", async () => {
    const s = await funded();
    const first = await requested(s, CASH);
    const second = await requested(s, AMOUNT);
    for (const who of ["manager", "supervisor"] as const) {
      expect((await signRequest(s, first.id, who)).status).toBe(202);
    }
    await flow.drainAll();
    expect(await statusOf(first.id)).toBe("pending");
    // The pool holds no idle cash now: the second request cannot be signed.
    const refused = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${second.id}/prepare`,
    );
    expect(refused.status).toBe(409);
    expect(await json(refused)).toEqual({
      error: "WITHDRAWAL_EXCEEDS_IDLE_CASH",
    });
    expect(await statusOf(second.id)).toBe("signing");
  });

  it("lets only the pool's manager ask, and only its manager and supervisor sign", async () => {
    const s = await funded();
    expect((await request(s, AMOUNT, s.officerDid)).status).toBe(404);
    expect((await request(s, AMOUNT, s.supervisorDid)).status).toBe(404);
    const created = await requested(s);

    // A second manager of the koperasi who is not the pool's manager on chain: 422.
    const { did, key } = await secondManager(s);
    const second = await approve(did, key, `${base(s)}/${created.id}`);
    expect(second.status).toBe(422);
    expect(await json(second)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });

    // The manager signing with another wallet's key is refused too.
    const prepared = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${created.id}/prepare`,
    );
    const body = await json<PreparedBody>(prepared);
    const forged = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${created.id}/sign`,
      { nonce: body.nonce, signature: await signRaw(s.supervisorKey, body) },
    );
    expect(forged.status).toBe(422);

    // A manager signs once; the supervisor's slot is not theirs.
    expect((await signRequest(s, created.id, "manager")).status).toBe(202);
    const again = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${created.id}/prepare`,
    );
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "APPROVAL_USED" });
    expect(await statusOf(created.id)).toBe("signing");
  });

  it("cancels a pending withdrawal on one officer's signature and gives the cash back", async () => {
    const s = await funded();
    const created = await pending(s);
    expect(await idleCash(s)).toBe(CASH - AMOUNT);

    const response = await cancel(s, created.id, "officer");
    expect(response.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(response);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "cancelWithdrawal",
      idempotencyKey: `withdraw-cancel:${created.id}`,
    });
    expect(await statusOf(created.id)).toBe("cancelling");
    // A second cancel finds it on its way.
    const again = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${created.id}/cancel/prepare`,
    );
    expect(again.status).toBe(409);

    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect(await idleCash(s)).toBe(CASH);
    expect(await escrowOf(s, "koperasi_escrow")).toBe(CASH);
    expect(await escrowOf(s, "koperasi")).toBeUndefined();
    await assertLedgerConsistent(flow.t.db);
    expect(await noticesOf(s, "withdrawal_cancelled")).toBe(3);

    // A cancelled withdrawal is never executed, however long it waits.
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    expect(await statusOf(created.id)).toBe("cancelled");
  });

  it("cancels only a pending or blocked withdrawal", async () => {
    const s = await funded();
    const created = await requested(s);
    const signing = await flow.t.call(
      s.officerDid,
      "POST",
      `${base(s)}/${created.id}/cancel/prepare`,
    );
    expect(signing.status).toBe(409);
    expect(await json(signing)).toEqual({ error: "INVALID_STATUS" });
  });

  const discard = (s: PoolSetup, id: string, did: string): Promise<Response> =>
    flow.t.call(did, "POST", `${base(s)}/${id}/discard`);

  it("lets any signer drop a withdrawal still being signed, with no call on chain", async () => {
    const s = await funded();
    for (const who of ["officer", "manager", "supervisor"] as const) {
      const created = await requested(s);
      // The manager has signed; the supervisor never will.
      expect((await signRequest(s, created.id, "manager")).status).toBe(202);

      const response = await discard(s, created.id, s[`${who}Did`]);
      expect(response.status, who).toBe(200);
      expect(WithdrawalDiscarded.parse(await response.json())).toEqual({
        id: created.id,
        status: "cancelled",
      });

      const dropped = await row(created.id);
      expect(dropped).toMatchObject({
        status: "cancelled",
        requestJobId: null,
        cancelJobId: null,
      });
      // What the manager signed can never be carried by a call.
      const signatures = await flow.t.db
        .select()
        .from(poolSignedApprovals)
        .where(eq(poolSignedApprovals.subjectId, created.id));
      expect(signatures).toHaveLength(1);
      expect(signatures[0]?.voidedAt).not.toBeNull();
      expect(signatures[0]?.consumedByJobId).toBeNull();
      const jobs = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.idempotencyKey, `withdraw-req:${created.id}`));
      expect(jobs).toEqual([]);
      const trail = await flow.t.db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, "withdrawal.discarded"),
            eq(auditLog.objectId, created.id),
          ),
        );
      expect(trail).toHaveLength(1);
      expect(trail[0]?.actorUserId).toBe(await flow.t.userId(s[`${who}Did`]));

      // Dropped for good: nothing more is signed or dropped.
      const again = await discard(s, created.id, s.officerDid);
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "INVALID_STATUS" });
      const late = await flow.t.call(
        s.supervisorDid,
        "POST",
        `${base(s)}/${created.id}/prepare`,
      );
      expect(late.status).toBe(409);
    }
    expect(await noticesOf(s, "withdrawal_cancelled")).toBe(9);
    // Nothing was ever sent: the pool still holds all of its cash.
    expect(await idleCash(s)).toBe(CASH);
  });

  it("drops only a withdrawal being signed", async () => {
    const s = await funded();
    const waiting = await pending(s);
    const refused = await discard(s, waiting.id, s.officerDid);
    expect(refused.status).toBe(409);
    expect(await json(refused)).toEqual({ error: "INVALID_STATUS" });
    expect(await statusOf(waiting.id)).toBe("pending");
    expect(await idleCash(s)).toBe(CASH - AMOUNT);
  });

  it("refuses and voids a signature that arrives after the withdrawal was dropped", async () => {
    const s = await funded();
    const created = await requested(s);
    const path = `${base(s)}/${created.id}`;
    const stale = await row(created.id);
    const prepared = await json<PreparedBody>(
      await flow.t.call(s.managerDid, "POST", `${path}/prepare`),
    );
    // The discard lands after the sign request read the status, before its signature is kept.
    expect((await discard(s, created.id, s.officerDid)).status).toBe(200);
    await expect(
      signWithdrawal(
        {
          db: flow.t.db,
          config: { chain: flow.chainConfig },
          clock: flow.t.clock,
          client: flow.clients.public,
        },
        {
          withdrawal: stale,
          userId: await flow.t.userId(s.managerDid),
          role: "manager",
          nonce: prepared.nonce,
          signature: await signRaw(s.managerKey, prepared),
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "INVALID_STATUS" });
    const signatures = await flow.t.db
      .select()
      .from(poolSignedApprovals)
      .where(eq(poolSignedApprovals.subjectId, created.id));
    expect(signatures).toHaveLength(1);
    expect(signatures[0]?.voidedAt).not.toBeNull();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect((await row(created.id)).requestJobId).toBeNull();
  });

  it("never queues a dropped withdrawal, even with both signatures stored", async () => {
    const s = await funded();
    const created = await requested(s);
    const path = `${base(s)}/${created.id}`;
    expect((await signRequest(s, created.id, "manager")).status).toBe(202);
    const prepared = await json<PreparedBody>(
      await flow.t.call(s.supervisorDid, "POST", `${path}/prepare`),
    );
    const { pause, unpause } = poolPauser(chain, flow.clients.public);
    await pause(s.pool);
    try {
      await signPoolApproval(
        {
          db: flow.t.db,
          config: { chain: flow.chainConfig },
          clock: flow.t.clock,
          client: flow.clients.public,
        },
        {
          koperasiId: s.koperasiId,
          userId: await flow.t.userId(s.supervisorDid),
          subjectKind: "withdrawal",
          subjectId: created.id,
          action: "Withdraw",
          ...withdrawalApproval(await row(created.id)),
          requiredRole: "supervisor",
          nonce: prepared.nonce,
          signature: await signRaw(s.supervisorKey, prepared),
        },
      );
      expect((await discard(s, created.id, s.officerDid)).status).toBe(200);
    } finally {
      await unpause(s.pool);
    }
    expect(await sweep()).toMatchObject({ withdrawal_requests: 0 });
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect((await row(created.id)).requestJobId).toBeNull();
    expect(await idleCash(s)).toBe(CASH);
  });

  it("cancels while the pool is paused, and takes no new request", async () => {
    const s = await funded();
    const created = await pending(s);
    const open = await requested(s, 1_000_000);

    const { pause, unpause } = poolPauser(chain, flow.clients.public);
    await pause(s.pool);
    try {
      const refused = await request(s, AMOUNT);
      expect(refused.status).toBe(409);
      expect(await json(refused)).toEqual({ error: "POOL_PAUSED" });
      const prepare = await flow.t.call(
        s.managerDid,
        "POST",
        `${base(s)}/${open.id}/prepare`,
      );
      expect(prepare.status).toBe(409);
      expect(await json(prepare)).toEqual({ error: "POOL_PAUSED" });

      // The delay is over, but a paused pool is left alone by the sweeper.
      await flow.advanceDays(2);
      expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
      expect(await statusOf(created.id)).toBe("pending");

      // A cancellation is not gated by the pause.
      const cancelled = await cancel(s, created.id, "supervisor");
      expect(cancelled.status).toBe(202);
      await flow.drainAll();
      expect(await statusOf(created.id)).toBe("cancelled");
      expect(await idleCash(s)).toBe(CASH);
    } finally {
      await unpause(s.pool);
    }
  });

  it("queues the execution once a paused pool runs again", async () => {
    const s = await funded();
    const created = await pending(s);
    const { pause, unpause } = poolPauser(chain, flow.clients.public);
    await flow.advanceDays(2);
    await pause(s.pool);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    await unpause(s.pool);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("paid");
  });

  it("blocks a withdrawal whose execution reverted because the account changed, and cancels it", async () => {
    const s = await funded();
    const created = await pending(s);
    // Changing the account needs Task 3's proposal: stand in for the revert it would cause.
    const stored = await row(created.id);
    const job = await enqueue(flow.t.db, {
      kind: "executeWithdrawal",
      idempotencyKey: `withdraw-exec:${created.id}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName: "executeWithdrawal",
      args: [stored.payoutRef],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "WithdrawalAccountChanged" })
      .where(eq(relayerJobs.id, job.id));
    await flow.t.admin
      .update(withdrawals)
      .set({ status: "executing", executeJobId: job.id })
      .where(eq(withdrawals.id, created.id));

    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await row(created.id)).toMatchObject({
      status: "blocked",
      lastError: "WithdrawalAccountChanged",
    });
    expect(await noticesOf(s, "withdrawal_blocked")).toBe(3);
    // Blocked, it is never executed again; it can only be cancelled.
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    const read = await flow.t.call(
      s.managerDid,
      "GET",
      `${base(s)}/${created.id}`,
    );
    expect(await json(read)).toMatchObject({
      status: "blocked",
      lastError: "WithdrawalAccountChanged",
    });

    expect((await cancel(s, created.id, "officer")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect(await idleCash(s)).toBe(CASH);
    await assertLedgerConsistent(flow.t.db);
  });

  it("queues an execution again after a call that reverted for being early", async () => {
    const s = await funded();
    const created = await pending(s);
    // Hand the pool the execution before its time: the relayer's simulation reverts it.
    const stored = await row(created.id);
    const early = await enqueue(flow.t.db, {
      kind: "executeWithdrawal",
      idempotencyKey: `withdraw-exec:${created.id}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName: "executeWithdrawal",
      args: [stored.payoutRef],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(withdrawals)
      .set({ status: "executing", executeJobId: early.id })
      .where(eq(withdrawals.id, created.id));
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1, confirmed: 0 });
    const [reverted] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, early.id));
    expect(reverted).toMatchObject({
      status: "reverted",
      lastError: "WithdrawalNotReady",
    });

    // Back to pending, then still not due: nothing is queued.
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await row(created.id)).toMatchObject({
      status: "pending",
      lastError: "WithdrawalNotReady",
    });
    await flow.advanceDays(2);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("paid");
    expect(await escrowOf(s, "koperasi_escrow")).toBe(await idleCash(s));
  });

  it("rejects a withdrawal whose request the pool refused", async () => {
    const s = await funded();
    // Both are asked for all the cash while the pool still holds it: the second request reverts.
    const first = await requested(s, CASH);
    const second = await requested(s, CASH);
    for (const created of [first, second]) {
      for (const who of ["manager", "supervisor"] as const) {
        expect((await signRequest(s, created.id, who)).status).toBe(202);
      }
    }
    expect(await flow.drainRaw()).toMatchObject({ confirmed: 1, reverted: 1 });
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await row(first.id)).toMatchObject({ status: "pending" });
    expect(await row(second.id)).toMatchObject({
      status: "rejected",
      lastError: "InsufficientIdleCash",
    });
    await assertLedgerConsistent(flow.t.db);
  });

  it("answers 404 to a stranger on every route, and to a borrower", async () => {
    const s = await funded();
    const created = await pending(s);
    const stranger = await flow.provision(`wd-other-${++counter}`);
    const borrowerDid = "did:privy:wd-stranger";
    await flow.t.call(borrowerDid, "GET", "/me");
    const path = `${base(s)}/${created.id}`;
    const probes: [string, string, unknown?][] = [
      ["POST", base(s), { amount: AMOUNT }],
      ["GET", base(s)],
      ["GET", path],
      ["POST", `${path}/prepare`],
      ["POST", `${path}/sign`, { nonce: "1", signature: "0x00" }],
      ["POST", `${path}/cancel/prepare`],
      ["POST", `${path}/cancel/sign`, { nonce: "1", signature: "0x00" }],
      ["POST", `${path}/discard`],
    ];
    // Another koperasi's manager and officer, and someone with no part in any of them.
    for (const did of [stranger.managerDid, stranger.officerDid, borrowerDid]) {
      for (const [method, url, body] of probes) {
        const response = await flow.t.call(did, method, url, body);
        expect(response.status, `${did} ${method} ${url}`).toBe(404);
      }
    }
    // Another koperasi's id in the path is no way to its withdrawal either.
    const crossed = await flow.t.call(
      s.managerDid,
      "GET",
      `/koperasi/${stranger.koperasiId}/withdrawals/${created.id}`,
    );
    expect(crossed.status).toBe(404);
    expect((await flow.t.call(null, "GET", base(s))).status).toBe(401);
  });

  it("lists the withdrawals newest first", async () => {
    const s = await funded();
    const older = await requested(s, 1_000_000);
    const newer = await requested(s, 2_000_000);
    const response = await flow.t.call(s.officerDid, "GET", base(s));
    expect(response.status).toBe(200);
    WithdrawalList.parse(await response.clone().json());
    const { withdrawals: listed } = await json<{
      withdrawals: { id: string; status: string }[];
    }>(response);
    expect(listed.map((x) => x.id)).toEqual([newer.id, older.id]);
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual([
      "amount",
      "createdAt",
      "executableAt",
      "id",
      "lastError",
      "status",
    ]);
    // A withdrawal is the koperasi's own: no other koperasi's list shows it.
    const other = await flow.provision(`wd-list-${++counter}`);
    const theirs = await flow.t.call(other.officerDid, "GET", base(other));
    expect(
      (await json<{ withdrawals: unknown[] }>(theirs)).withdrawals,
    ).toEqual([]);
  });
  it("takes a third unnamed revert of an execution as a block, and a named one resets the count", async () => {
    const s = await funded();
    const created = await pending(s);
    const strike = async (error: string) => {
      await executionReverted(s, created.id, error);
      expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
      return row(created.id);
    };
    expect(await strike("TransactionReverted")).toMatchObject({
      status: "pending",
      executeReverts: 1,
      lastError: "TransactionReverted",
    });
    expect(await strike("UnknownRevert")).toMatchObject({
      status: "pending",
      executeReverts: 2,
    });
    // A revert that only says "not now" is not a strike against the withdrawal: the run starts over.
    expect(await strike("WithdrawalNotReady")).toMatchObject({
      status: "pending",
      executeReverts: 0,
    });
    expect(await strike("SomethingNew")).toMatchObject({ executeReverts: 1 });
    expect(await strike("TransactionReverted")).toMatchObject({
      status: "pending",
      executeReverts: 2,
    });
    expect(await noticesOf(s, "withdrawal_blocked")).toBe(0);
    expect(await strike("TransactionReverted")).toMatchObject({
      status: "blocked",
      executeReverts: 3,
      lastError: "TransactionReverted",
    });
    expect(await noticesOf(s, "withdrawal_blocked")).toBe(3);

    // Blocked, it is not executed again, and can be cancelled.
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    expect((await cancel(s, created.id, "officer")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect(await idleCash(s)).toBe(CASH);
  });

  it("puts a withdrawal whose cancellation reverted back where it was, and cancels again under a new key", async () => {
    const s = await funded();
    const created = await pending(s);
    const first = await cancel(s, created.id, "officer");
    expect(first.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(first);
    expect(await row(created.id)).toMatchObject({
      status: "cancelling",
      statusBeforeCancel: "pending",
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "TransactionReverted" })
      .where(eq(relayerJobs.id, jobId));

    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await row(created.id)).toMatchObject({
      status: "pending",
      lastError: "TransactionReverted",
    });
    const again = await cancel(s, created.id, "supervisor");
    expect(again.status).toBe(202);
    const retry = await json<{ jobId: string }>(again);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, retry.jobId));
    expect(job?.idempotencyKey).toBe(`withdraw-cancel:${created.id}:${jobId}`);
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("cancelled");
    expect(await idleCash(s)).toBe(CASH);
    await assertLedgerConsistent(flow.t.db);
  });

  it("puts a blocked withdrawal whose cancellation reverted back to blocked", async () => {
    const s = await funded();
    const created = await pending(s);
    await executionReverted(s, created.id, "WithdrawalOffRampChanged");
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await statusOf(created.id)).toBe("blocked");

    const queued = await cancel(s, created.id, "manager");
    const { jobId } = await json<{ jobId: string }>(queued);
    expect((await row(created.id)).statusBeforeCancel).toBe("blocked");
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "UnknownRevert" })
      .where(eq(relayerJobs.id, jobId));
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    expect(await statusOf(created.id)).toBe("blocked");
  });

  it("lets an admin queue a withdrawal's burn again once it reverted", async () => {
    const s = await funded();
    const created = await pending(s);
    await flow.advanceDays(2);
    // A stuck earlier job of the bridge holds the burn back, so the withdrawal waits in `paying_out`.
    const blocker = await enqueue(flow.t.db, {
      kind: "burnFrom",
      idempotencyKey: "stub-blocker",
      sender: "bridge",
      address: chain.deployments.mockIdrx,
      abi: "mockIdrx",
      functionName: "burnFrom",
      args: [s.pool, s.pool, 1n, keccak256(stringToBytes("blocker"))],
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "failed" })
      .where(eq(relayerJobs.id, blocker.id));
    await sweep();
    await flow.drainAll();
    const waiting = await row(created.id);
    expect(waiting.status).toBe("paying_out");
    const [burn] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, waiting.burnJobId ?? ""));
    expect(burn?.status).toBe("queued");

    // Not yet reverted: nothing to retry. Nobody but an admin may.
    const retryPath = `/admin/withdrawals/${created.id}/retry-burn`;
    expect((await flow.t.call(ADMIN_DID, "POST", retryPath)).status).toBe(409);
    // A burn that may still be mined (needs_reconcile) is not queued a second time.
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "needs_reconcile" })
      .where(eq(relayerJobs.id, burn?.id ?? ""));
    expect((await flow.t.call(ADMIN_DID, "POST", retryPath)).status).toBe(409);
    expect((await row(created.id)).burnJobId).toBe(burn?.id);
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "TransactionReverted" })
      .where(eq(relayerJobs.id, burn?.id ?? ""));
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted" })
      .where(eq(relayerJobs.id, blocker.id));
    expect((await flow.t.call(s.managerDid, "POST", retryPath)).status).toBe(
      404,
    );
    expect(
      (
        await flow.t.call(
          ADMIN_DID,
          "POST",
          `/admin/withdrawals/${crypto.randomUUID()}/retry-burn`,
        )
      ).status,
    ).toBe(404);

    const retried = await flow.t.call(ADMIN_DID, "POST", retryPath);
    expect(retried.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(retried);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    const key = `withdraw-burn:${created.id}:1`;
    expect(job).toMatchObject({
      kind: "burnFrom",
      sender: "bridge",
      idempotencyKey: key,
    });
    expect(((job?.args ?? []) as unknown[])[3]).toBe(
      keccak256(stringToBytes(key)),
    );
    expect((await row(created.id)).burnJobId).toBe(jobId);
    const audits = await flow.t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "withdrawal.burn_retried"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ objectId: created.id });
    // The burn is on its way: a second retry has nothing to do.
    expect((await flow.t.call(ADMIN_DID, "POST", retryPath)).status).toBe(409);

    await flow.drainAll();
    const paid = await row(created.id);
    expect(paid.status).toBe("paid");
    expect(await escrowOf(s, "koperasi")).toBe(AMOUNT);
    expect(await escrowOf(s, "koperasi_escrow")).toBe(await idleCash(s));
    const legs = (await flow.t.db.select().from(fiatLedger)).filter(
      (x) => x.kind === "withdrawal" || x.kind === "withdrawal_escrow",
    );
    expect(legs.every((x) => x.relayerJobId === jobId)).toBe(true);
    await assertLedgerConsistent(flow.t.db);
  });

  it("refuses to prepare or sign a request whose withdrawal account changed since", async () => {
    const s = await funded();
    const created = await requested(s);
    await flow.t.admin
      .update(withdrawals)
      .set({ accountRef: keccak256(stringToBytes("an older account")) })
      .where(eq(withdrawals.id, created.id));
    const path = `${base(s)}/${created.id}`;
    for (const [step, body] of [
      ["prepare", undefined],
      ["sign", { nonce: "1", signature: "0x00" }],
    ] as const) {
      const response = await flow.t.call(
        s.managerDid,
        "POST",
        `${path}/${step}`,
        body,
      );
      expect(response.status, step).toBe(409);
      expect(await json(response)).toEqual({ error: "STALE_DATA" });
    }
  });

  it("queues a request whose signatures were both in before a pause, once the pool runs again", async () => {
    const s = await funded();
    const created = await requested(s);
    const path = `${base(s)}/${created.id}`;
    expect((await signRequest(s, created.id, "manager")).status).toBe(202);
    const prepared = await json<PreparedBody>(
      await flow.t.call(s.supervisorDid, "POST", `${path}/prepare`),
    );
    const { pause, unpause } = poolPauser(chain, flow.clients.public);
    await pause(s.pool);
    try {
      // The pause came between the gate and the signature: it is stored, but nothing can be queued.
      await signPoolApproval(
        {
          db: flow.t.db,
          config: { chain: flow.chainConfig },
          clock: flow.t.clock,
          client: flow.clients.public,
        },
        {
          koperasiId: s.koperasiId,
          userId: await flow.t.userId(s.supervisorDid),
          subjectKind: "withdrawal",
          subjectId: created.id,
          action: "Withdraw",
          ...withdrawalApproval(await row(created.id)),
          requiredRole: "supervisor",
          nonce: prepared.nonce,
          signature: await signRaw(s.supervisorKey, prepared),
        },
      );
      expect(await sweep()).toMatchObject({ withdrawal_requests: 0 });
      expect(await statusOf(created.id)).toBe("signing");
    } finally {
      await unpause(s.pool);
    }
    expect(await sweep()).toMatchObject({ withdrawal_requests: 1 });
    expect((await row(created.id)).status).toBe("requesting");
    // Sweeping again finds nothing more to queue.
    expect(await sweep()).toMatchObject({ withdrawal_requests: 0 });
    await flow.drainAll();
    expect(await statusOf(created.id)).toBe("pending");
    expect(await idleCash(s)).toBe(CASH - AMOUNT);
  });

  it("refuses a second manager's signature once the manager's is in", async () => {
    const s = await funded();
    const created = await requested(s);
    expect((await signRequest(s, created.id, "manager")).status).toBe(202);
    const { did } = await secondManager(s);
    const response = await flow.t.call(
      did,
      "POST",
      `${base(s)}/${created.id}/prepare`,
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "APPROVAL_USED" });
    expect(await statusOf(created.id)).toBe("signing");
  });
  it("changes nothing for a snapshot of a reverted job the withdrawal has moved on from", async () => {
    const s = await funded();
    const created = await pending(s);
    await executionReverted(s, created.id, "TransactionReverted");
    // The snapshot the sweeper read: executing, waiting on a reverted job.
    const [stuck] = await flow.t.db
      .select({ withdrawal: withdrawals, job: relayerJobs })
      .from(withdrawals)
      .innerJoin(relayerJobs, eq(relayerJobs.id, withdrawals.executeJobId))
      .where(eq(withdrawals.id, created.id));
    if (!stuck) throw new Error("no snapshot");
    // Meanwhile the withdrawal went on: a new execution is live.
    const live = await enqueue(flow.t.db, {
      kind: "executeWithdrawal",
      idempotencyKey: `withdraw-exec:${created.id}:${stuck.job.id}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName: "executeWithdrawal",
      args: [stuck.withdrawal.payoutRef],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(withdrawals)
      .set({ executeJobId: live.id, executeReverts: 0 })
      .where(eq(withdrawals.id, created.id));

    const deps = {
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
    };
    expect(await settleStuckWithdrawal(deps, stuck)).toBe(false);
    expect(await row(created.id)).toMatchObject({
      status: "executing",
      executeJobId: live.id,
      executeReverts: 0,
    });
    // And it also did not move when the row left `executing` altogether.
    await flow.t.admin
      .update(withdrawals)
      .set({ status: "pending" })
      .where(eq(withdrawals.id, created.id));
    expect(await settleStuckWithdrawal(deps, stuck)).toBe(false);
    expect(await statusOf(created.id)).toBe("pending");
  });

  it("keeps no signature of a cancellation refused because the withdrawal moved on", async () => {
    const s = await funded();
    const created = await pending(s);
    const prepared = await flow.t.call(
      s.officerDid,
      "POST",
      `${base(s)}/${created.id}/cancel/prepare`,
    );
    expect(prepared.status).toBe(200);
    const body = await json<PreparedBody>(prepared);
    // The snapshot the request holds says pending; by the time it signs, the sweeper has taken the withdrawal on.
    const snapshot = await row(created.id);
    await flow.t.admin
      .update(withdrawals)
      .set({ status: "executing" })
      .where(eq(withdrawals.id, created.id));
    await expect(
      signCancel(
        {
          db: flow.t.db,
          config: { chain: flow.chainConfig },
          clock: flow.t.clock,
          client: flow.clients.public,
        },
        {
          withdrawal: snapshot,
          userId: await flow.t.userId(s.officerDid),
          nonce: body.nonce,
          signature: await signRaw(s.officerKey, body),
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "INVALID_STATUS" });
    expect(
      await flow.t.db
        .select()
        .from(poolSignedApprovals)
        .where(
          and(
            eq(poolSignedApprovals.subjectId, created.id),
            eq(poolSignedApprovals.action, "CancelWithdrawal"),
          ),
        ),
    ).toHaveLength(0);
  });

  it("asks the pool what became of a cancellation that reverted as not pending", async () => {
    const s = await funded();
    const gone = await pending(s);
    const paid = await pending(s);
    expect((await cancel(s, gone.id, "officer")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(gone.id)).toBe("cancelled");
    await flow.advanceDays(2);
    await sweep();
    await flow.drainAll();
    expect(await statusOf(paid.id)).toBe("paid");
    const waiting = await pending(s);

    // Each of the three is `cancelling` on a cancellation the pool refused as not pending.
    for (const id of [gone.id, paid.id, waiting.id]) {
      const job = await revertedJob(
        s,
        "cancelWithdrawal",
        "WithdrawalNotPending",
      );
      await flow.t.admin
        .update(withdrawals)
        .set({
          status: "cancelling",
          statusBeforeCancel: "pending",
          cancelJobId: job.id,
        })
        .where(eq(withdrawals.id, id));
    }
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 2 });
    // Cancelled on chain already: it is cancelled here too.
    expect(await statusOf(gone.id)).toBe("cancelled");
    // Executed on chain: left for the execution's own path, and marked.
    expect(await row(paid.id)).toMatchObject({
      status: "cancelling",
      lastError: "ExecutedOnChain",
    });
    // Still pending on chain: back where it was.
    expect(await row(waiting.id)).toMatchObject({
      status: "pending",
      lastError: "WithdrawalNotPending",
    });

    // The mark is made once: the pool is not asked about it again.
    const reads: string[] = [];
    const client = {
      ...flow.clients.public,
      readContract: (args: { functionName: string }) => {
        reads.push(args.functionName);
        return flow.clients.public.readContract(
          args as Parameters<typeof flow.clients.public.readContract>[0],
        );
      },
    } as typeof flow.clients.public;
    await settleRevertedWithdrawals({
      db: flow.t.db,
      client,
      clock: flow.t.clock,
    });
    expect(reads).not.toContain("getWithdrawal");
  });

  it("goes on with the other due withdrawals when one cannot be queued", async () => {
    const first = await funded();
    const second = await funded();
    const a = await pending(first);
    const b = await pending(second);
    await flow.advanceDays(2);
    const failing = {
      ...flow.clients.public,
      readContract: (args: { address: string; functionName: string }) =>
        args.functionName === "paused" &&
        args.address.toLowerCase() === first.pool.toLowerCase()
          ? Promise.reject(new Error("node timed out"))
          : flow.clients.public.readContract(
              args as Parameters<typeof flow.clients.public.readContract>[0],
            ),
    } as typeof flow.clients.public;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await executeDueWithdrawals({
        db: flow.t.db,
        client: failing,
        clock: flow.t.clock,
      }),
    ).toBe(1);
    expect(await statusOf(a.id)).toBe("pending");
    expect(await statusOf(b.id)).toBe("executing");
    expect(
      log.mock.calls.some((call) =>
        String(call[0]).includes("withdrawal_execute_failed"),
      ),
    ).toBe(true);
    log.mockRestore();
  });
});
