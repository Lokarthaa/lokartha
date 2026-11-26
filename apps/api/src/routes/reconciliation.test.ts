import {
  mockIdrxAbi,
  ReconciliationList,
  ReconciliationRunResult,
  type ReconciliationRunView,
  type SimDayResult,
  toUnits,
} from "@lokartha/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  type Hex,
  keccak256,
  type PublicClient,
  stringToBytes,
  zeroHash,
} from "viem";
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
  fiatDeposits,
  fiatLedger,
  koperasi,
  notificationsOutbox,
  reconciliationAlarms,
  reconciliationRuns,
  relayerJobs,
  repayments,
  withdrawals,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { logger } from "../logger";
import { enqueue } from "../relayer/jobs";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { runSimDay } from "../services/sim-day";
import { ADMIN_DID, seedKoperasi, seedPool } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  createLoanFlow,
  DEFAULT_CASH,
  json,
  type LoanFlow,
  type PoolSetup,
  type PreparedBody,
} from "../test/loan-flow";
import { signRaw } from "../test/withdrawal-signing";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const DAY_MS = 86_400_000;
const CASH = 100_000_000;
const AMOUNT = 5_000_000;
const STRAY = 1_000_000;
const MISMATCH_MESSAGE =
  "Saldo pool dan rekening escrow tidak cocok. Tim Lokartha sedang memeriksa.";

describe.skipIf(skip)(
  "the daily reconciliation of a pool",
  { timeout: 120_000 },
  () => {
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
    // The days these tests advance move the chain's clock too, and tokens
    // minted to a pool stay there: each test gets the chain as it was.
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

    /** A funded pool: the cash is deposited through the routes, so the pool and the escrow agree. */
    async function funded(): Promise<PoolSetup> {
      const setup = await flow.provision(`rec-${++counter}`);
      await flow.deposit(setup, CASH, `rec-cash-${counter}`);
      return setup;
    }
    const today = (): string =>
      new Date(flow.t.clock.nowMs()).toISOString().slice(0, 10);

    const run = async (
      koperasiId?: string,
    ): Promise<ReconciliationRunResult> => {
      const response = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/reconciliation/run",
        koperasiId ? { koperasiId } : {},
      );
      expect(response.status).toBe(200);
      return ReconciliationRunResult.parse(await response.json());
    };
    /** The one run of `s` the request wrote. */
    const runOf = async (s: PoolSetup): Promise<ReconciliationRunView> => {
      const { runs, failed } = await run(s.koperasiId);
      expect(failed).toEqual([]);
      expect(runs).toHaveLength(1);
      const [only] = runs;
      if (!only) throw new Error("no run");
      return only;
    };
    const alarmsOf = (s: PoolSetup) =>
      flow.t.db
        .select()
        .from(reconciliationAlarms)
        .where(eq(reconciliationAlarms.koperasiId, s.koperasiId))
        .orderBy(asc(reconciliationAlarms.openedAt));
    const noticesOf = (s: PoolSetup) =>
      flow.t.db
        .select()
        .from(notificationsOutbox)
        .where(
          and(
            eq(notificationsOutbox.koperasiId, s.koperasiId),
            eq(notificationsOutbox.kind, "reconciliation_alarm"),
          ),
        );
    const runRows = (s: PoolSetup) =>
      flow.t.db
        .select()
        .from(reconciliationRuns)
        .where(eq(reconciliationRuns.koperasiId, s.koperasiId));
    /**
     * Tokens minted to the pool with no credit to the escrow: the pool is ahead
     * of the ledger. The nonce is read from the chain, which a test that reverts
     * to a snapshot has rewound under the wallet's own count.
     */
    async function stray(s: PoolSetup): Promise<void> {
      const wallet = flow.clients.wallets.bridge;
      const nonce = await flow.clients.public.getTransactionCount({
        address: wallet.account.address,
        blockTag: "pending",
      });
      const hash = await wallet.writeContract({
        address: chain.deployments.mockIdrx,
        abi: mockIdrxAbi,
        functionName: "mintToPool",
        args: [
          s.pool,
          toUnits(STRAY),
          0,
          keccak256(stringToBytes(`stray:${s.pool}`)),
          zeroHash,
        ],
        nonce,
      });
      await flow.clients.public.waitForTransactionReceipt({ hash });
    }

    /**
     * A withdrawal of the pool that is signed and due, its burn held back by a
     * stuck earlier job of the bridge: it waits in `paying_out`.
     */
    async function payingOut(
      s: PoolSetup,
    ): Promise<{ id: string; blockerId: string }> {
      const base = `/koperasi/${s.koperasiId}/withdrawals`;
      const requested = await flow.t.call(s.managerDid, "POST", base, {
        amount: AMOUNT,
      });
      expect(requested.status).toBe(201);
      const { id } = await json<{ id: string }>(requested);
      for (const [did, key] of [
        [s.managerDid, s.managerKey],
        [s.supervisorDid, s.supervisorKey],
      ] as [string, Hex][]) {
        const prepared = await flow.t.call(
          did,
          "POST",
          `${base}/${id}/prepare`,
        );
        expect(prepared.status).toBe(200);
        const body = await json<PreparedBody>(prepared);
        const signed = await flow.t.call(did, "POST", `${base}/${id}/sign`, {
          nonce: body.nonce,
          signature: await signRaw(key, body),
        });
        expect(signed.status).toBe(202);
      }
      await flow.drainAll();
      await flow.advanceDays(2);
      const blocker = await enqueue(flow.t.db, {
        kind: "burnFrom",
        idempotencyKey: "rec-wd-blocker",
        sender: "bridge",
        address: chain.deployments.mockIdrx,
        abi: "mockIdrx",
        functionName: "burnFrom",
        args: [s.pool, s.pool, 1n, keccak256(stringToBytes("b"))],
      });
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "failed" })
        .where(eq(relayerJobs.id, blocker.id));
      await sweepDeadlines({
        db: flow.t.db,
        client: flow.clients.public,
        clock: flow.t.clock,
      });
      await flow.drainAll();
      return { id, blockerId: blocker.id };
    }

    describe("the balance of the pool against the escrow", () => {
      it("is ok on a clean day, and the same day run again updates its row", async () => {
        const s = await funded();
        const first = await runOf(s);
        expect(first).toMatchObject({
          koperasiId: s.koperasiId,
          simDay: today(),
          status: "ok",
          poolUnits: toUnits(CASH).toString(),
          inFlightUnits: "0",
          escrowUnits: toUnits(CASH).toString(),
          differenceUnits: "0",
          heldDeposits: 0,
          qrisGapUnits: "0",
        });
        expect(await alarmsOf(s)).toEqual([]);

        const again = await runOf(s);
        expect(again.id).toBe(first.id);
        expect(await runRows(s)).toHaveLength(1);
        const listed = ReconciliationList.parse(
          await (
            await flow.t.call(
              ADMIN_DID,
              "GET",
              `/admin/reconciliation?koperasiId=${s.koperasiId}`,
            )
          ).json(),
        );
        expect(listed.runs.map((r) => r.id)).toEqual([first.id]);
        expect(listed.alarms).toEqual([]);
        await assertLedgerConsistent(flow.t.db);
      });

      it("counts a disbursement whose burn is still queued as in flight", async () => {
        // The relayer says that the bridge is held back, as it should.
        vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const { applied, principal } = await flow.approvedLoan("rec-loan");
        // A stuck earlier job of the bridge holds the burn back.
        const blocker = await enqueue(flow.t.db, {
          kind: "burnFrom",
          idempotencyKey: "rec-blocker",
          sender: "bridge",
          address: chain.deployments.mockIdrx,
          abi: "mockIdrx",
          functionName: "burnFrom",
          args: [applied.pool, applied.pool, 1n, keccak256(stringToBytes("b"))],
        });
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "failed" })
          .where(eq(relayerJobs.id, blocker.id));
        const agreed = await flow.t.call(
          applied.did,
          "POST",
          `${flow.appPath(applied, "/terms")}`,
          { agree: true, askedForOtherFees: false },
        );
        expect(agreed.status).toBe(202);
        await flow.drainAll();
        expect(await flow.dbStatus(applied)).toBe("active");
        const [burn] = await flow.t.db
          .select()
          .from(relayerJobs)
          .where(
            and(
              eq(relayerJobs.applicationId, applied.applicationId),
              eq(relayerJobs.kind, "burnFrom"),
            ),
          );
        expect(burn?.status).toBe("queued");

        // The tokens are at the off-ramp and the escrow is not debited yet.
        const waiting = await runOf(applied);
        expect(waiting).toMatchObject({
          status: "ok",
          poolUnits: toUnits(DEFAULT_CASH - principal).toString(),
          inFlightUnits: toUnits(principal).toString(),
          escrowUnits: toUnits(DEFAULT_CASH).toString(),
          differenceUnits: "0",
        });
        expect(await alarmsOf(applied)).toEqual([]);

        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted" })
          .where(eq(relayerJobs.id, blocker.id));
        await flow.drainAll();
        const paid = await runOf(applied);
        expect(paid).toMatchObject({
          id: waiting.id,
          status: "ok",
          poolUnits: toUnits(DEFAULT_CASH - principal).toString(),
          inFlightUnits: "0",
          escrowUnits: toUnits(DEFAULT_CASH - principal).toString(),
        });
        await assertLedgerConsistent(flow.t.db);
      });

      it("counts a withdrawal that is paying out, its burn still queued, as in flight", async () => {
        // The relayer says that the bridge is held back, as it should.
        vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const s = await funded();
        const { id, blockerId } = await payingOut(s);
        const [waiting] = await flow.t.db
          .select()
          .from(withdrawals)
          .where(eq(withdrawals.id, id));
        expect(waiting?.status).toBe("paying_out");

        expect(await runOf(s)).toMatchObject({
          status: "ok",
          poolUnits: toUnits(CASH - AMOUNT).toString(),
          inFlightUnits: toUnits(AMOUNT).toString(),
          escrowUnits: toUnits(CASH).toString(),
          differenceUnits: "0",
        });

        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted" })
          .where(eq(relayerJobs.id, blockerId));
        await flow.drainAll();
        expect(
          (
            await flow.t.db
              .select()
              .from(withdrawals)
              .where(eq(withdrawals.id, id))
          )[0]?.status,
        ).toBe("paid");
        expect(await runOf(s)).toMatchObject({
          status: "ok",
          poolUnits: toUnits(CASH - AMOUNT).toString(),
          inFlightUnits: "0",
          escrowUnits: toUnits(CASH - AMOUNT).toString(),
        });
        expect(await alarmsOf(s)).toEqual([]);
      });

      it("opens no alarm while a withdrawal's burn reverts, is retried and confirms", async () => {
        // The relayer says that the bridge is held back, as it should.
        vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const s = await funded();
        const { id, blockerId } = await payingOut(s);
        const [waiting] = await flow.t.db
          .select()
          .from(withdrawals)
          .where(eq(withdrawals.id, id));
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted", lastError: "TransactionReverted" })
          .where(
            and(
              eq(relayerJobs.id, waiting?.burnJobId ?? ""),
              eq(relayerJobs.kind, "burnFrom"),
            ),
          );
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted" })
          .where(eq(relayerJobs.id, blockerId));
        // Reverted, not yet confirmed: the tokens are still counted at the off-ramp.
        expect(await runOf(s)).toMatchObject({
          status: "ok",
          inFlightUnits: toUnits(AMOUNT).toString(),
          differenceUnits: "0",
        });

        const retried = await flow.t.call(
          ADMIN_DID,
          "POST",
          `/admin/withdrawals/${id}/retry-burn`,
        );
        expect(retried.status).toBe(202);
        expect(await runOf(s)).toMatchObject({
          status: "ok",
          inFlightUnits: toUnits(AMOUNT).toString(),
        });
        await flow.drainAll();
        expect(await runOf(s)).toMatchObject({
          status: "ok",
          poolUnits: toUnits(CASH - AMOUNT).toString(),
          inFlightUnits: "0",
          escrowUnits: toUnits(CASH - AMOUNT).toString(),
        });
        expect(await alarmsOf(s)).toEqual([]);
        await assertLedgerConsistent(flow.t.db);
      });

      it("opens an escrow_mismatch alarm once, and tells each signer of it once", async () => {
        const s = await funded();
        await stray(s);

        const first = await runOf(s);
        expect(first).toMatchObject({
          status: "mismatch",
          poolUnits: toUnits(CASH + STRAY).toString(),
          escrowUnits: toUnits(CASH).toString(),
          differenceUnits: `-${toUnits(STRAY)}`,
        });
        const [alarm, ...others] = await alarmsOf(s);
        expect(others).toEqual([]);
        expect(alarm).toMatchObject({
          kind: "escrow_mismatch",
          dedupeKey: "escrow",
          amount: STRAY,
          runId: first.id,
          resolvedAt: null,
          resolvedBy: null,
        });
        const notices = await noticesOf(s);
        // The three signers, and the admin.
        expect(notices).toHaveLength(4);
        expect(new Set(notices.map((n) => n.subjectId))).toEqual(
          new Set([alarm?.id]),
        );
        // The app's clock stamps the alarm.
        expect(alarm?.openedAt.getTime()).toBe(flow.t.clock.nowMs());
        expect(notices[0]?.payload).toEqual({
          koperasiId: s.koperasiId,
          subjectId: alarm?.id,
          kind: "reconciliation_alarm",
          amount: STRAY,
          message: MISMATCH_MESSAGE,
        });
        const admin = await flow.t.userId(ADMIN_DID);
        expect(notices.map((n) => n.recipientUserId)).toContain(admin);

        const again = await runOf(s);
        expect(again.id).toBe(first.id);
        expect(await alarmsOf(s)).toHaveLength(1);
        expect(await noticesOf(s)).toHaveLength(4);
        expect(await runRows(s)).toHaveLength(1);
        const listed = ReconciliationList.parse(
          await (
            await flow.t.call(
              ADMIN_DID,
              "GET",
              `/admin/reconciliation?status=mismatch&limit=5`,
            )
          ).json(),
        );
        expect(listed.runs.map((r) => r.id)).toEqual([first.id]);
        expect(listed.alarms.map((a) => a.id)).toEqual([alarm?.id]);
      });

      it("closes the alarm itself once a run finds the balances agree", async () => {
        const s = await funded();
        const before = await chainRpc("evm_snapshot", []);
        await stray(s);
        expect((await runOf(s)).status).toBe("mismatch");
        // The stray tokens are gone, as if the mint never happened.
        await chainRpc("evm_revert", [before]);
        // A run that reads an older block than the day's stored run writes nothing.
        expect((await runOf(s)).status).toBe("mismatch");
        await flow.mine(2);

        expect((await runOf(s)).status).toBe("ok");
        const [alarm] = await alarmsOf(s);
        expect(alarm?.resolvedAt).not.toBeNull();
        expect(alarm).toMatchObject({ resolvedBy: null, note: "auto" });
        const listed = ReconciliationList.parse(
          await (
            await flow.t.call(ADMIN_DID, "GET", "/admin/reconciliation")
          ).json(),
        );
        expect(listed.alarms).toEqual([]);
        // All of them: the resolved one shows how it was closed.
        const all = ReconciliationList.parse(
          await (
            await flow.t.call(
              ADMIN_DID,
              "GET",
              `/admin/reconciliation?alarms=all&koperasiId=${s.koperasiId}&limit=10`,
            )
          ).json(),
        );
        expect(all.alarms).toHaveLength(1);
        expect(all.alarms[0]).toMatchObject({
          id: alarm?.id,
          kind: "escrow_mismatch",
          resolvedBy: null,
          note: "auto",
          resolvedAt: new Date(flow.t.clock.nowMs()).toISOString(),
        });
        expect(
          (
            await flow.t.call(
              ADMIN_DID,
              "GET",
              "/admin/reconciliation?alarms=some",
            )
          ).status,
        ).toBe(400);
      });

      it("opens an escrow_mismatch when the escrow is ahead of the pool", async () => {
        const s = await funded();
        const AHEAD = 5_000_000;
        // The ledger credited the escrow with nothing behind it on chain: the
        // balanced rows a mismatch needs are written as the superuser, with the
        // triggers off for this one transaction.
        await flow.t.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(
            sql`update fiat_accounts set balance = balance + ${AHEAD}
                 where owner_kind = 'koperasi_escrow' and koperasi_id = ${s.koperasiId}`,
          );
        });
        const run = await runOf(s);
        expect(run).toMatchObject({
          status: "mismatch",
          poolUnits: toUnits(CASH).toString(),
          escrowUnits: toUnits(CASH + AHEAD).toString(),
          differenceUnits: toUnits(AHEAD).toString(),
        });
        const [alarm] = await alarmsOf(s);
        expect(alarm).toMatchObject({
          kind: "escrow_mismatch",
          amount: AHEAD,
          resolvedAt: null,
        });
      });

      /** A call of the pool of `s` that the relayer has broadcast, as the relayer leaves it. */
      async function broadcast(
        s: PoolSetup,
        status: "sent" | "confirmed",
        receipt?: { blockNumber: number },
      ): Promise<string> {
        const job = await enqueue(flow.t.db, {
          kind: "mintToPool",
          idempotencyKey: `rec-pending-${crypto.randomUUID()}`,
          sender: "bridge",
          address: chain.deployments.mockIdrx,
          abi: "mockIdrx",
          functionName: "mintToPool",
          args: [s.pool, 1n, 0, keccak256(stringToBytes("p")), zeroHash],
          koperasiId: s.koperasiId,
        });
        await flow.t.admin
          .update(relayerJobs)
          .set({ status, ...(receipt ? { receipt } : {}) })
          .where(eq(relayerJobs.id, job.id));
        return job.id;
      }

      it("does not open an escrow_mismatch while a call that moves the pool is on its way", async () => {
        const s = await funded();
        await stray(s);
        await broadcast(s, "sent");

        const waiting = await runOf(s);
        expect(waiting).toMatchObject({
          status: "mismatch",
          differenceUnits: `-${toUnits(STRAY)}`,
        });
        const stored = await runRows(s);
        expect(stored[0]?.details).toMatchObject({ pendingJobs: 1 });
        expect(await alarmsOf(s)).toEqual([]);
        expect(await noticesOf(s)).toEqual([]);

        // Confirmed in a block after the one the pool was read at counts the same.
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "confirmed", receipt: { blockNumber: 999_999_999 } })
          .where(eq(relayerJobs.status, "sent"));
        await runOf(s);
        expect((await runRows(s))[0]?.details).toMatchObject({
          pendingJobs: 1,
        });
        expect(await alarmsOf(s)).toEqual([]);

        // Confirmed in a block the balance already includes: nothing is waiting for.
        await flow.t.admin
          .update(relayerJobs)
          .set({ receipt: { blockNumber: 1 } })
          .where(eq(relayerJobs.status, "confirmed"));
        await runOf(s);
        expect((await runRows(s))[0]?.details).toMatchObject({
          pendingJobs: 0,
        });
        expect(await alarmsOf(s)).toHaveLength(1);
      });

      it("opens it all the same once the oldest such call has not changed for fifteen minutes", async () => {
        const s = await funded();
        await stray(s);
        const job = await broadcast(s, "sent");
        await runOf(s);
        expect(await alarmsOf(s)).toEqual([]);

        await flow.t.admin
          .update(relayerJobs)
          .set({ updatedAt: new Date(Date.now() - 16 * 60_000) })
          .where(eq(relayerJobs.id, job));
        await runOf(s);
        const [alarm] = await alarmsOf(s);
        expect(alarm).toMatchObject({ kind: "escrow_mismatch", amount: STRAY });
        expect(await noticesOf(s)).toHaveLength(4);
      });
    });

    describe("held deposits", () => {
      const record = async (s: PoolSetup, ref: string): Promise<string> => {
        const response = await flow.t.call(
          s.managerDid,
          "POST",
          `/fiat/koperasi/${s.koperasiId}/deposits`,
          { amount: 2_000_000, ref },
        );
        expect(response.status).toBe(201);
        return (await json<{ id: string }>(response)).id;
      };
      const backdate = (id: string, ms: number) =>
        flow.t.admin
          .update(fiatDeposits)
          .set({
            recordedSimAt: new Date(Date.parse(`${today()}T00:00:00Z`) - ms),
          })
          .where(eq(fiatDeposits.id, id));

      it("counts a deposit's age by the simulated clock it was recorded at", async () => {
        const s = await funded();
        await flow.advanceDays(3);
        await record(s, "held-late");
        // Its row was made by the real clock, days before the simulated day.
        expect(await runOf(s)).toMatchObject({ heldDeposits: 0 });
        await flow.advanceDays(1);
        expect(await runOf(s)).toMatchObject({ heldDeposits: 0 });
        expect(await alarmsOf(s)).toEqual([]);
        // More than a simulated day pending.
        await flow.advanceDays(1);
        expect(await runOf(s)).toMatchObject({ heldDeposits: 1 });
        expect(await alarmsOf(s)).toHaveLength(1);
      });

      it("opens deposit_held for a deposit pending more than a simulated day, once, and closes it when it settles", async () => {
        const s = await funded();
        const old = await record(s, "held-old");
        const recent = await record(s, "held-recent");
        await backdate(old, 2 * DAY_MS);
        await backdate(recent, DAY_MS / 2);

        const first = await runOf(s);
        expect(first).toMatchObject({ status: "mismatch", heldDeposits: 1 });
        const [alarm, ...others] = await alarmsOf(s);
        expect(others).toEqual([]);
        expect(alarm).toMatchObject({
          kind: "deposit_held",
          dedupeKey: old,
          amount: 2_000_000,
          details: { depositId: old },
        });
        expect(await noticesOf(s)).toHaveLength(4);

        await runOf(s);
        expect(await alarmsOf(s)).toHaveLength(1);
        expect(await noticesOf(s)).toHaveLength(4);

        const settled = await flow.t.call(
          ADMIN_DID,
          "POST",
          `/fiat/deposits/${old}/settle`,
        );
        expect(settled.status).toBe(202);
        await flow.drainAll();
        const after = await runOf(s);
        expect(after).toMatchObject({ id: first.id, heldDeposits: 0 });
        const [closed] = await alarmsOf(s);
        expect(closed).toMatchObject({ resolvedBy: null, note: "auto" });
        expect(closed?.resolvedAt).not.toBeNull();
        // The recent deposit is not held yet, and the pool still agrees with the escrow once it settles.
        expect(after.status).toBe("ok");
      });
    });

    describe("QRIS splits", () => {
      const runDay = async (): Promise<SimDayResult> => {
        const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
        expect(response.status).toBe(200);
        return json<SimDayResult>(response);
      };

      it("opens qris_gap for a split nobody took over, and closes it once it is settled", async () => {
        const { applied } = await flow.activeLoan("rec-qris");
        await flow.t.admin
          .update(koperasi)
          .set({ qrisSplitBps: 10_000 })
          .where(eq(koperasi.id, applied.koperasiId));
        const day = await runDay();
        expect(day.reconciled).toBe(1);
        expect(day.alarmsOpened).toBe(0);
        const [split] = await flow.t.db
          .select()
          .from(repayments)
          .where(eq(repayments.applicationId, applied.applicationId));
        if (!split?.relayerJobId) throw new Error("no split");
        // Still on its way: counted.
        expect(await runOf(applied)).toMatchObject({
          status: "ok",
          qrisGapUnits: "0",
        });

        // The chain rejected it, and nothing has taken over or given it back.
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted" })
          .where(eq(relayerJobs.id, split.relayerJobId));
        await flow.t.admin
          .update(repayments)
          .set({ status: "rejected" })
          .where(eq(repayments.id, split.id));
        const gap = await runOf(applied);
        expect(gap).toMatchObject({
          status: "mismatch",
          qrisGapUnits: toUnits(split.amount).toString(),
        });
        const [alarm] = await alarmsOf(applied);
        expect(alarm).toMatchObject({
          kind: "qris_gap",
          dedupeKey: today(),
          amount: split.amount,
          resolvedAt: null,
        });
        expect(await noticesOf(applied)).toHaveLength(4);

        // The next run queues the split again; its own reconciliation closes the alarm.
        const next = await runDay();
        expect(next).toMatchObject({ reconciled: 1, alarmsOpened: 0 });
        const [closed] = await alarmsOf(applied);
        expect(closed).toMatchObject({ resolvedBy: null, note: "auto" });
        expect(closed?.resolvedAt).not.toBeNull();
        await flow.drainAll();
        expect(await runOf(applied)).toMatchObject({
          status: "ok",
          qrisGapUnits: "0",
        });
        expect(await alarmsOf(applied)).toHaveLength(1);
      });

      it("lets a burn that reverted be retried after a split was booked, with no alarm", async () => {
        // The relayer says that the bridge is held back, as it should.
        vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const { applied, principal } = await flow.approvedLoan("rec-retry");
        const agreed = await flow.t.call(
          applied.did,
          "POST",
          flow.appPath(applied, "/terms"),
          { agree: true, askedForOtherFees: false },
        );
        expect(agreed.status).toBe(202);
        // Everything up to the disbursement; its burn is left queued.
        await flow.drainUntil("disburse");
        expect(await flow.dbStatus(applied)).toBe("active");
        const [burn] = await flow.t.db
          .select()
          .from(relayerJobs)
          .where(
            and(
              eq(relayerJobs.applicationId, applied.applicationId),
              eq(relayerJobs.kind, "burnFrom"),
            ),
          );
        expect(burn?.status).toBe("queued");
        await flow.t.admin
          .update(relayerJobs)
          .set({ status: "reverted", lastError: "TransactionReverted" })
          .where(eq(relayerJobs.id, burn?.id ?? ""));

        // A day goes by and books the borrower's QRIS split.
        await flow.t.admin
          .update(koperasi)
          .set({ qrisSplitBps: 10_000 })
          .where(eq(koperasi.id, applied.koperasiId));
        const day = await runDay();
        expect(day.alarmsOpened).toBe(0);
        await flow.drainAll();
        const ledgerOf = (kind: string) =>
          flow.t.db
            .select()
            .from(fiatLedger)
            .where(eq(fiatLedger.kind, kind as "disbursement"));
        expect((await ledgerOf("repayment_qris")).length).toBeGreaterThan(0);
        expect(await ledgerOf("disbursement")).toHaveLength(0);

        const retried = await flow.t.call(
          ADMIN_DID,
          "POST",
          `/admin/applications/${applied.applicationId}/retry-disbursement`,
        );
        expect(retried.status).toBe(202);
        await flow.drainAll();
        // The borrower is credited the principal once, on top of what the split paid in.
        expect(await ledgerOf("disbursement")).toHaveLength(1);
        expect(await ledgerOf("disbursement_escrow")).toHaveLength(1);
        const me = await json<{ balance: number }>(
          await flow.t.call(applied.did, "GET", "/fiat/me"),
        );
        expect(me.balance).toBeGreaterThanOrEqual(principal);
        expect(await runOf(applied)).toMatchObject({
          status: "ok",
          inFlightUnits: "0",
          qrisGapUnits: "0",
          differenceUnits: "0",
        });
        expect(await alarmsOf(applied)).toEqual([]);
        await assertLedgerConsistent(flow.t.db);
      });
    });

    describe("running every koperasi", () => {
      it("reconciles each pool at the end of a simulated day, and a koperasi that fails does not stop the others", async () => {
        const s = await funded();
        await stray(s);
        // A koperasi whose pool is only an address, which holds no tokens.
        const other = await seedKoperasi(flow.t, "rec-other");
        const { poolAddress } = await seedPool(flow.t, other.koperasiId);
        // A koperasi without a pool is not reconciled.
        await seedKoperasi(flow.t, "rec-nopool");

        const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
        expect(response.status).toBe(200);
        expect(await json<SimDayResult>(response)).toMatchObject({
          reconciled: 2,
          alarmsOpened: 1,
          failed: [],
        });
        expect((await runRows(s))[0]?.status).toBe("mismatch");
        expect(
          (
            await flow.t.db
              .select()
              .from(reconciliationRuns)
              .where(eq(reconciliationRuns.koperasiId, other.koperasiId))
          )[0]?.status,
        ).toBe("ok");

        // The chain cannot be read for one pool: it is logged, and the other is reconciled.
        const warn = vi
          .spyOn(logger, "warn")
          .mockImplementation(() => undefined);
        const reader = flow.clients.public;
        const failing = {
          ...reader,
          readContract: (call: { args?: readonly unknown[] }) => {
            if (call.args?.[0] === poolAddress) {
              return Promise.reject(new Error("rpc down"));
            }
            return (reader.readContract as (c: unknown) => unknown)(call);
          },
        } as unknown as PublicClient;
        const result = await runSimDay({
          db: flow.t.db,
          client: failing,
          clock: flow.t.clock,
          token: chain.deployments.mockIdrx,
        });
        expect(result).toMatchObject({
          reconciled: 1,
          alarmsOpened: 0,
          failed: [],
        });
        expect(warn).toHaveBeenCalledWith("reconcile_failed", {
          subjectKind: "koperasi",
          subjectId: other.koperasiId,
          reason: "Error",
          message: "rpc down",
        });
      });
    });

    describe("resolving an alarm by hand", () => {
      it("records the note and the admin, audits it, and refuses a second resolution", async () => {
        const s = await funded();
        await stray(s);
        await runOf(s);
        const [alarm] = await alarmsOf(s);
        if (!alarm) throw new Error("no alarm");
        const path = `/admin/reconciliation/alarms/${alarm.id}/resolve`;

        for (const note of ["ab", "x".repeat(501), "   ab  "]) {
          expect(
            (await flow.t.call(ADMIN_DID, "POST", path, { note })).status,
          ).toBe(400);
        }
        expect(
          (
            await flow.t.call(ADMIN_DID, "POST", path, {
              note: "Setoran manual dicek, selisih dijelaskan",
              extra: true,
            })
          ).status,
        ).toBe(400);

        const note = "Selisih dari setoran uji, sudah diperiksa";
        const resolved = await flow.t.call(ADMIN_DID, "POST", path, { note });
        expect(resolved.status).toBe(200);
        const admin = await flow.t.userId(ADMIN_DID);
        expect(await json<Record<string, unknown>>(resolved)).toMatchObject({
          id: alarm.id,
          kind: "escrow_mismatch",
          resolvedBy: admin,
          note,
        });
        const [stored] = await alarmsOf(s);
        expect(stored).toMatchObject({ resolvedBy: admin, note });
        expect(stored?.resolvedAt).not.toBeNull();
        const [entry] = await flow.t.db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, "reconciliation.alarm_resolved"));
        expect(entry).toMatchObject({
          actorUserId: admin,
          objectType: "reconciliation_alarm",
          objectId: alarm.id,
        });

        const again = await flow.t.call(ADMIN_DID, "POST", path, { note });
        expect(again.status).toBe(409);
        expect(await json<{ error: string }>(again)).toEqual({
          error: "RECONCILIATION_ALARM_RESOLVED",
        });
        expect(
          (
            await flow.t.call(
              ADMIN_DID,
              "POST",
              `/admin/reconciliation/alarms/${crypto.randomUUID()}/resolve`,
              { note },
            )
          ).status,
        ).toBe(404);

        // The mismatch is still there: the next run opens a new alarm and tells the signers of it.
        await runOf(s);
        expect(await alarmsOf(s)).toHaveLength(2);
        expect(await noticesOf(s)).toHaveLength(8);
      });
    });

    describe("who may see it", () => {
      it("answers anyone but an admin as it answers an unknown route", async () => {
        const s = await funded();
        await stray(s);
        await runOf(s);
        const [alarm] = await alarmsOf(s);
        const body = { koperasiId: s.koperasiId };
        const calls: [string, string, unknown][] = [
          ["POST", "/admin/reconciliation/run", body],
          ["GET", "/admin/reconciliation", undefined],
          [
            "POST",
            `/admin/reconciliation/alarms/${alarm?.id}/resolve`,
            { note: "Dicek manual oleh pengurus" },
          ],
        ];
        for (const did of [s.managerDid, s.officerDid, s.supervisorDid]) {
          for (const [method, path, payload] of calls) {
            const response = await flow.t.call(did, method, path, payload);
            expect(response.status).toBe(404);
            expect(await json<{ error: string }>(response)).toEqual({
              error: "NOT_FOUND",
            });
          }
        }
        for (const [method, path, payload] of calls) {
          expect((await flow.t.call(null, method, path, payload)).status).toBe(
            401,
          );
        }
        const [open] = await alarmsOf(s);
        expect(open?.resolvedAt).toBeNull();
      });

      it("refuses a run for an unknown koperasi and one without a pool", async () => {
        const unknown = await flow.t.call(
          ADMIN_DID,
          "POST",
          "/admin/reconciliation/run",
          { koperasiId: crypto.randomUUID() },
        );
        expect(unknown.status).toBe(404);
        const bare = await seedKoperasi(flow.t, "rec-bare");
        const none = await flow.t.call(
          ADMIN_DID,
          "POST",
          "/admin/reconciliation/run",
          { koperasiId: bare.koperasiId },
        );
        expect(none.status).toBe(409);
        expect(await json<{ error: string }>(none)).toEqual({
          error: "POOL_NOT_READY",
        });
        expect(
          (
            await flow.t.call(ADMIN_DID, "POST", "/admin/reconciliation/run", {
              koperasiId: "nope",
            })
          ).status,
        ).toBe(400);
      });
    });
  },
);
