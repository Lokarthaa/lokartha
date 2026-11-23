import { fromUnits, koperasiPoolAbi, toUnits } from "@lokartha/shared";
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
} from "vitest";
import {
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
    const body = await json<PreparedBody>(prepared);
    return flow.t.call(did, "POST", `${path}/sign`, {
      nonce: body.nonce,
      signature: await signRaw(key, body),
    });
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
      expect(await json(read)).toMatchObject({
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

  it("refuses a request for more than the idle cash, or for no cash, with 409", async () => {
    const s = await funded();
    for (const amount of [CASH + 1, 0, -5, 1.5]) {
      const response = await request(s, amount);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({
        error: "WITHDRAWAL_EXCEEDS_IDLE_CASH",
      });
    }
    expect((await request(s, "5000000")).status).toBe(400);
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
    const did = "did:privy:wd-second-manager";
    const key = generatePrivateKey();
    await bindTestWallet(flow.t, did, key);
    await flow.t.admin.insert(koperasiMembers).values({
      userId: await flow.t.userId(did),
      koperasiId: s.koperasiId,
      role: "koperasi_manager",
      status: "active",
    });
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
});
