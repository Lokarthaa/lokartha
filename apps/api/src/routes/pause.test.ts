import {
  fromUnits,
  koperasiPoolAbi,
  PauseTransaction,
  PauseView,
  toUnits,
} from "@lokartha/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  type Address,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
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
  auditLog,
  fiatAccounts,
  notificationsOutbox,
  poolPauseEvents,
  relayerJobs,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { ADMIN_DID, seedKoperasi } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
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

type Action = "pause" | "unpause";

interface Tx {
  to: Address;
  data: Hex;
  chainId: number;
  summary: string;
}

interface Confirmed {
  id: string;
  scope: string;
  koperasiId: string | null;
  action: Action;
  status: string;
  txHash: string;
}

describe.skipIf(skip)("emergency pause", { timeout: 120_000 }, () => {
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
  // Pauses and the days these tests advance live on the chain: each test gets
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

  // The deployer holds PAUSER and ADMIN: it stands for the Lokartha admin's wallet.
  const sendAsAdmin = async (to: Address, data: Hex): Promise<Hex> => {
    const wallet = createWalletClient({
      account: privateKeyToAccount(chain.keys.admin),
      chain: defineChain({
        id: chain.deployments.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });
    const hash = await wallet.sendTransaction({ to, data });
    await flow.clients.public.waitForTransactionReceipt({ hash });
    return hash;
  };

  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`ps-${++counter}`);
    await flow.deposit(setup, CASH, `ps-cash-${counter}`);
    return setup;
  }

  /** Rupiah in the koperasi's escrow or withdrawal account, or undefined when it has none yet. */
  async function escrowOf(
    s: PoolSetup,
    kind: "koperasi_escrow" | "koperasi",
  ): Promise<number | undefined> {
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

  const poolBase = (s: PoolSetup, action: Action): string =>
    `/admin/koperasi/${s.koperasiId}/${action}`;
  const globalBase = (action: Action): string => `/admin/${action}-all`;
  const prepare = (base: string, did: string | null = ADMIN_DID) =>
    flow.t.call(did, "POST", `${base}/transaction`, {});
  const confirm = (base: string, txHash: unknown, did = ADMIN_DID) =>
    flow.t.call(did, "POST", base, { txHash });

  /** The admin prepares, sends and confirms; returns the confirmed event. */
  async function done(base: string): Promise<Confirmed> {
    const prepared = await prepare(base);
    expect(prepared.status).toBe(200);
    PauseTransaction.parse(await prepared.clone().json());
    const tx = await json<Tx>(prepared);
    const hash = await sendAsAdmin(tx.to, tx.data);
    const confirmed = await confirm(base, hash);
    expect(confirmed.status).toBe(200);
    PauseView.parse(await confirmed.clone().json());
    return json<Confirmed>(confirmed);
  }
  const pausePool = (s: PoolSetup) => done(poolBase(s, "pause"));
  const unpausePool = (s: PoolSetup) => done(poolBase(s, "unpause"));
  const pauseAll = () => done(globalBase("pause"));
  const unpauseAll = () => done(globalBase("unpause"));

  const isPaused = (pool: Address): Promise<boolean> =>
    flow.clients.public.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "paused",
    });

  const eventsOf = (where?: ReturnType<typeof eq>) =>
    flow.t.db.select().from(poolPauseEvents).where(where);
  async function noticesOf(koperasiId: string, kind: string) {
    return flow.t.db
      .select()
      .from(notificationsOutbox)
      .where(
        and(
          eq(notificationsOutbox.koperasiId, koperasiId),
          eq(notificationsOutbox.kind, kind),
        ),
      );
  }
  const signerIds = async (s: PoolSetup): Promise<string[]> =>
    (
      await Promise.all(
        [s.officerDid, s.managerDid, s.supervisorDid].map((did) =>
          flow.t.userId(did),
        ),
      )
    ).sort();
  const sweep = () =>
    sweepDeadlines({
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
    });

  describe("preparing and recording", () => {
    it("prepares the pool's own pause and unpause, and records each from its receipt", async () => {
      const s = await flow.provision("ps-record");
      for (const action of ["pause", "unpause"] as const) {
        const prepared = await prepare(poolBase(s, action));
        expect(prepared.status).toBe(200);
        const tx = await json<Tx>(prepared);
        expect(tx).toMatchObject({
          to: s.pool,
          chainId: chain.deployments.chainId,
        });
        expect(tx.data).toMatch(/^0x[0-9a-f]{8}$/);
        expect(tx.summary.length).toBeGreaterThan(10);
        const [row] = await eventsOf(
          and(
            eq(poolPauseEvents.koperasiId, s.koperasiId),
            eq(poolPauseEvents.action, action),
          ),
        );
        expect(row).toMatchObject({ status: "prepared", scope: "pool" });
        // Nothing is said, and nothing changes, before the transaction is mined.
        expect(await noticesOf(s.koperasiId, `pool_${action}d`)).toHaveLength(
          0,
        );

        const hash = await sendAsAdmin(tx.to, tx.data);
        expect(await isPaused(s.pool)).toBe(action === "pause");
        const confirmed = await confirm(poolBase(s, action), hash);
        expect(confirmed.status).toBe(200);
        expect(await json<Confirmed>(confirmed)).toMatchObject({
          id: row?.id,
          scope: "pool",
          koperasiId: s.koperasiId,
          action,
          status: "confirmed",
          txHash: hash,
        });
        const [after] = await eventsOf(eq(poolPauseEvents.id, row?.id ?? ""));
        expect(after?.confirmedAt).toBeInstanceOf(Date);
      }
      const audits = await flow.t.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(
          inArray(auditLog.action, [
            "pool_pause.transaction_prepared",
            "pool_pause.confirmed",
          ]),
        );
      expect(audits.map((a) => a.action).sort()).toEqual([
        "pool_pause.confirmed",
        "pool_pause.confirmed",
        "pool_pause.transaction_prepared",
        "pool_pause.transaction_prepared",
      ]);
    });

    it("prepares and records the global pause and unpause on the factory", async () => {
      const s = await flow.provision("ps-global");
      for (const action of ["pause", "unpause"] as const) {
        const prepared = await prepare(globalBase(action));
        expect(prepared.status).toBe(200);
        const tx = await json<Tx>(prepared);
        expect(getAddress(tx.to)).toBe(getAddress(chain.deployments.factory));
        const hash = await sendAsAdmin(tx.to, tx.data);
        expect(await isPaused(s.pool)).toBe(action === "pause");
        const confirmed = await confirm(globalBase(action), hash);
        expect(confirmed.status).toBe(200);
        expect(await json<Confirmed>(confirmed)).toMatchObject({
          scope: "global",
          koperasiId: null,
          action,
          status: "confirmed",
        });
      }
    });

    it("answers the same transaction again with the event it recorded", async () => {
      const s = await flow.provision("ps-again");
      const first = await pausePool(s);
      const again = await confirm(poolBase(s, "pause"), first.txHash);
      expect(again.status).toBe(200);
      expect(await json<Confirmed>(again)).toMatchObject({ id: first.id });
      expect(await eventsOf()).toHaveLength(1);
      expect(await noticesOf(s.koperasiId, "pool_paused")).toHaveLength(3);
    });

    it("refuses a transaction recorded for another koperasi or another action (PAUSE_TX_USED)", async () => {
      const a = await flow.provision("ps-used-a");
      const b = await flow.provision("ps-used-b");
      const first = await pausePool(a);
      let response = await confirm(poolBase(b, "pause"), first.txHash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "PAUSE_TX_USED" });
      response = await confirm(poolBase(a, "unpause"), first.txHash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "PAUSE_TX_USED" });
      response = await confirm(globalBase("pause"), first.txHash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "PAUSE_TX_USED" });
    });

    it("refuses a transaction whose input is not the one prepared (NO_MATCHING_ONCHAIN_EVENT)", async () => {
      const s = await flow.provision("ps-stale");
      // Prepared as an unpause, but the wallet sent a pause: the event is a PoolPaused.
      const prepared = await json<Tx>(await prepare(poolBase(s, "unpause")));
      const pause = await json<Tx>(await prepare(poolBase(s, "pause")));
      const sentPause = await sendAsAdmin(pause.to, pause.data);
      let response = await confirm(poolBase(s, "unpause"), sentPause);
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({
        error: "NO_MATCHING_ONCHAIN_EVENT",
      });
      // A pause that was never prepared for the koperasi is no pause to record.
      const other = await flow.provision("ps-stale-other");
      response = await confirm(poolBase(other, "pause"), sentPause);
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({
        error: "NO_MATCHING_ONCHAIN_EVENT",
      });
      // The pool's call is not the factory's, whatever was prepared.
      await prepare(globalBase("pause"));
      response = await confirm(globalBase("pause"), sentPause);
      expect(response.status).toBe(422);
      // Nothing was recorded.
      expect(await eventsOf(eq(poolPauseEvents.status, "confirmed"))).toEqual(
        [],
      );
      // What was prepared still works.
      const right = await sendAsAdmin(prepared.to, prepared.data);
      expect((await confirm(poolBase(s, "unpause"), right)).status).toBe(200);
    });

    it("refuses a hash with no transaction behind it", async () => {
      const s = await flow.provision("ps-nohash");
      await prepare(poolBase(s, "pause"));
      const response = await confirm(
        poolBase(s, "pause"),
        `0x${"ab".repeat(32)}`,
      );
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({
        error: "NO_MATCHING_ONCHAIN_EVENT",
      });
    });

    it("refuses a pause whose effect is gone by the time it is recorded (STALE_DATA)", async () => {
      const s = await flow.provision("ps-gone");
      const tx = await json<Tx>(await prepare(poolBase(s, "pause")));
      const hash = await sendAsAdmin(tx.to, tx.data);
      await poolPauser(chain, flow.clients.public).unpause(s.pool);
      const response = await confirm(poolBase(s, "pause"), hash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "STALE_DATA" });
      expect(await eventsOf(eq(poolPauseEvents.status, "confirmed"))).toEqual(
        [],
      );
    });

    it("discards an older prepared call of the same kind and adopts the transaction for the newest", async () => {
      const s = await flow.provision("ps-discard");
      await prepare(poolBase(s, "pause"));
      const tx = await json<Tx>(await prepare(poolBase(s, "pause")));
      const rows = await eventsOf(eq(poolPauseEvents.koperasiId, s.koperasiId));
      expect(rows.map((r) => r.status).sort()).toEqual([
        "discarded",
        "prepared",
      ]);
      // Another kind of the same koperasi is not touched.
      await prepare(poolBase(s, "unpause"));
      expect(
        await eventsOf(eq(poolPauseEvents.status, "prepared")),
      ).toHaveLength(2);

      const hash = await sendAsAdmin(tx.to, tx.data);
      const confirmed = await json<Confirmed>(
        await confirm(poolBase(s, "pause"), hash),
      );
      const newest = rows.find((r) => r.status === "prepared");
      expect(confirmed.id).toBe(newest?.id);
    });

    it("adopts a call whose preparation was replaced, when its transaction is the one that mined", async () => {
      const s = await flow.provision("ps-adopt");
      const first = await json<Tx>(await prepare(poolBase(s, "pause")));
      await prepare(poolBase(s, "pause"));
      // The wallet sent the first call after the second was prepared; both are the same call.
      const hash = await sendAsAdmin(first.to, first.data);
      const confirmed = await confirm(poolBase(s, "pause"), hash);
      expect(confirmed.status).toBe(200);
      expect(
        await eventsOf(eq(poolPauseEvents.status, "confirmed")),
      ).toHaveLength(1);
    });

    it("gives each pause its own notice, to every signer of that koperasi only", async () => {
      const s = await flow.provision("ps-notice");
      const other = await flow.provision("ps-notice-other");
      const first = await pausePool(s);
      await unpausePool(s);
      const second = await pausePool(s);
      const paused = await noticesOf(s.koperasiId, "pool_paused");
      expect(paused).toHaveLength(6);
      expect([...new Set(paused.map((n) => n.subjectId))].sort()).toEqual(
        [first.id, second.id].sort(),
      );
      expect([...new Set(paused.map((n) => n.recipientUserId))].sort()).toEqual(
        await signerIds(s),
      );
      expect(await noticesOf(s.koperasiId, "pool_unpaused")).toHaveLength(3);
      expect(await noticesOf(other.koperasiId, "pool_paused")).toHaveLength(0);
      expect(paused[0]?.payload).toMatchObject({
        koperasiId: s.koperasiId,
        kind: "pool_paused",
        message: expect.stringMatching(/pembayaran tetap berjalan/i),
      });
    });

    it("tells the signers of every koperasi with a pool of a global pause, and of its end only where service resumes", async () => {
      const a = await flow.provision("ps-gn-a");
      const b = await flow.provision("ps-gn-b");
      await pauseAll();
      for (const s of [a, b]) {
        const notices = await noticesOf(s.koperasiId, "pool_paused");
        expect(notices.map((n) => n.recipientUserId).sort()).toEqual(
          await signerIds(s),
        );
      }
      // A pool's own unpause under the global pause resumes nothing: no notice.
      await unpausePool(a);
      expect(await isPaused(a.pool)).toBe(true);
      expect(await noticesOf(a.koperasiId, "pool_unpaused")).toHaveLength(0);
      await unpauseAll();
      expect(await noticesOf(a.koperasiId, "pool_unpaused")).toHaveLength(3);
      expect(await noticesOf(b.koperasiId, "pool_unpaused")).toHaveLength(3);
    });

    it("does not announce a global unpause over a pool that is paused on its own", async () => {
      const a = await flow.provision("ps-own-a");
      const b = await flow.provision("ps-own-b");
      await pausePool(a);
      await pauseAll();
      await unpauseAll();
      expect(await isPaused(a.pool)).toBe(true);
      expect(await isPaused(b.pool)).toBe(false);
      expect(await noticesOf(a.koperasiId, "pool_unpaused")).toHaveLength(0);
      expect(await noticesOf(b.koperasiId, "pool_unpaused")).toHaveLength(3);
      await unpausePool(a);
      expect(await noticesOf(a.koperasiId, "pool_unpaused")).toHaveLength(3);
    });

    it("refuses a transaction mined before any call it matches was prepared (STALE_DATA)", async () => {
      const s = await flow.provision("ps-old");
      // The wallet sends a pause nobody prepared; a day later one is prepared.
      const hash = await sendAsAdmin(
        s.pool,
        encodeFunctionData({ abi: koperasiPoolAbi, functionName: "pause" }),
      );
      await flow.advanceDays(1);
      await flow.mine(1);
      await prepare(poolBase(s, "pause"));
      const response = await confirm(poolBase(s, "pause"), hash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "STALE_DATA" });
      expect(await eventsOf(eq(poolPauseEvents.status, "confirmed"))).toEqual(
        [],
      );
      // A transaction sent after the preparation is fine.
      const tx = await json<Tx>(await prepare(poolBase(s, "pause")));
      const fresh = await sendAsAdmin(tx.to, tx.data);
      expect((await confirm(poolBase(s, "pause"), fresh)).status).toBe(200);
    });

    it("adopts the first call for a transaction mined between two preparations", async () => {
      const s = await flow.provision("ps-between");
      const first = await json<Tx>(await prepare(poolBase(s, "pause")));
      const [firstRow] = await eventsOf(
        eq(poolPauseEvents.koperasiId, s.koperasiId),
      );
      const hash = await sendAsAdmin(first.to, first.data);
      await flow.advanceDays(1);
      await flow.mine(1);
      await prepare(poolBase(s, "pause"));
      const response = await confirm(poolBase(s, "pause"), hash);
      expect(response.status).toBe(200);
      expect(await json<Confirmed>(response)).toMatchObject({
        id: firstRow?.id,
        status: "confirmed",
      });
    });

    it("answers 404 to everyone but the admin, on every route", async () => {
      const s = await flow.provision("ps-404");
      const paths = [
        ...(["pause", "unpause"] as const).flatMap((action) => [
          poolBase(s, action),
          globalBase(action),
        ]),
      ];
      for (const base of paths) {
        for (const did of [s.managerDid, s.officerDid, null]) {
          for (const suffix of ["/transaction", ""]) {
            const response = await flow.t.call(
              did,
              "POST",
              `${base}${suffix}`,
              suffix === "" ? { txHash: `0x${"00".repeat(32)}` } : {},
            );
            expect(response.status, `${did} ${base}${suffix}`).toBe(
              did === null ? 401 : 404,
            );
          }
        }
      }
      expect(await eventsOf()).toEqual([]);
    });

    it("answers 404 for an unknown koperasi and 400 for a body that is no hash", async () => {
      const s = await flow.provision("ps-400");
      const missing = `/admin/koperasi/${crypto.randomUUID()}/pause`;
      expect((await prepare(missing)).status).toBe(404);
      expect((await confirm(missing, `0x${"00".repeat(32)}`)).status).toBe(404);
      for (const bad of ["nope", 5, `0x${"zz".repeat(32)}`, undefined]) {
        expect((await confirm(poolBase(s, "pause"), bad)).status).toBe(400);
      }
    });

    it("answers 409 POOL_NOT_READY for a koperasi without a pool", async () => {
      const seeded = await seedKoperasi(flow.t, "ps-nopool");
      const response = await prepare(
        `/admin/koperasi/${seeded.koperasiId}/pause`,
      );
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "POOL_NOT_READY" });
    });
  });

  describe("the gates", () => {
    const appBase = (a: Applied, rest: string): string => flow.appPath(a, rest);
    const refused = async (response: Response): Promise<void> => {
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "POOL_PAUSED" });
    };
    const jobsOfKind = (kind: "submit" | "startReview" | "approve") =>
      flow.t.db.select().from(relayerJobs).where(eq(relayerJobs.kind, kind));

    it("refuses a submit and a review start while the pool is paused, and takes them again once it runs", async () => {
      const setup = await flow.provision("ps-gate-a");
      const applied = await flow.apply(setup, "ps-gate-a");
      // The officer holds a prepared review when the pause comes.
      const prepared = await flow.t.call(
        applied.officerDid,
        "POST",
        appBase(applied, "/approvals/StartReview/prepare"),
      );
      expect(prepared.status).toBe(200);
      const body = await json<PreparedBody>(prepared);
      const submits = (await jobsOfKind("submit")).length;

      await pausePool(setup);
      await refused(
        await flow.t.call(applied.did, "POST", "/applications", {
          koperasiId: applied.koperasiId,
          amount: 2_000_000,
          tenorWeeks: 8,
          purpose: "stok barang",
        }),
      );
      await refused(
        await flow.t.call(
          applied.officerDid,
          "POST",
          appBase(applied, "/approvals/StartReview/prepare"),
        ),
      );
      await refused(
        await flow.t.call(
          applied.officerDid,
          "POST",
          appBase(applied, "/approvals/StartReview"),
          {
            nonce: body.nonce,
            signature: await signRaw(applied.officerKey, body),
          },
        ),
      );
      expect(await jobsOfKind("submit")).toHaveLength(submits);
      expect(await jobsOfKind("startReview")).toHaveLength(0);

      await unpausePool(setup);
      const sent = await flow.t.call(
        applied.officerDid,
        "POST",
        appBase(applied, "/approvals/StartReview"),
        {
          nonce: body.nonce,
          signature: await signRaw(applied.officerKey, body),
        },
      );
      expect(sent.status).toBe(202);
      await flow.drainAll();
      expect(await flow.dbStatus(applied)).toBe("under_review");
    });

    it("refuses a decision and its signature while the pool is paused", async () => {
      const setup = await funded();
      const applied = await flow.apply(setup, "ps-gate-b");
      const limit = await flow.scored(applied);
      await flow.reviewed(applied);
      const principal = Math.max(
        2_000_000,
        Math.floor(Math.min(limit, 5_000_000) / 1_000) * 1_000,
      );
      const prepared = await flow.decide(applied, principal);

      await pausePool(setup);
      await refused(
        await flow.t.call(
          applied.officerDid,
          "POST",
          appBase(applied, "/decision"),
          { kind: "approve", principal, termWeeks: 8, reason: "Arus kas baik" },
        ),
      );
      await refused(await flow.signApprove(applied, prepared));
      expect(await jobsOfKind("approve")).toHaveLength(0);

      await unpausePool(setup);
      expect((await flow.signApprove(applied, prepared)).status).toBe(202);
      await flow.drainAll();
      expect(await flow.dbStatus(applied)).toBe("approved");
    });

    it("refuses the borrower's confirmation of terms while the pool is paused", async () => {
      const { applied } = await flow.approvedLoan("ps-gate-c");
      const setup = applied;
      await pausePool(setup);
      await refused(
        await flow.t.call(applied.did, "POST", appBase(applied, "/terms"), {
          agree: true,
          askedForOtherFees: false,
        }),
      );
      expect(await flow.dbStatus(applied)).toBe("approved");
      await unpausePool(setup);
      expect(
        (
          await flow.t.call(applied.did, "POST", appBase(applied, "/terms"), {
            agree: true,
            askedForOtherFees: false,
          })
        ).status,
      ).toBe(202);
      await flow.drainAll();
      expect(await flow.dbStatus(applied)).toBe("active");
    });

    it("refuses a new withdrawal, and leaves a waiting one to the sweeper, on every pool of a global pause", async () => {
      const a = await funded();
      const b = await funded();
      const request = (s: PoolSetup) =>
        flow.t.call(
          s.managerDid,
          "POST",
          `/koperasi/${s.koperasiId}/withdrawals`,
          {
            amount: AMOUNT,
          },
        );
      // A withdrawal of `a` waits for its delay.
      const created = await json<{ id: string }>(await request(a));
      for (const who of ["manager", "supervisor"] as const) {
        const did = a[`${who}Did`];
        const path = `/koperasi/${a.koperasiId}/withdrawals/${created.id}`;
        const prepared = await json<PreparedBody>(
          await flow.t.call(did, "POST", `${path}/prepare`),
        );
        const signed = await flow.t.call(did, "POST", `${path}/sign`, {
          nonce: prepared.nonce,
          signature: await signRaw(a[`${who}Key`], prepared),
        });
        expect(signed.status).toBe(202);
      }
      await flow.drainAll();
      await flow.advanceDays(2);

      await pauseAll();
      for (const s of [a, b]) await refused(await request(s));
      expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
      expect(
        await flow.t.db
          .select()
          .from(relayerJobs)
          .where(eq(relayerJobs.kind, "executeWithdrawal")),
      ).toHaveLength(0);

      // A pool's own unpause does not lift the global one.
      await unpausePool(a);
      expect(await isPaused(a.pool)).toBe(true);
      await refused(await request(a));
      expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });

      await unpauseAll();
      expect(await isPaused(a.pool)).toBe(false);
      expect((await request(b)).status).toBe(201);
      expect(await sweep()).toMatchObject({ withdrawal_executions: 1 });
      await flow.drainAll();
      // The withdrawal that waited went through once the pause lifted: the books follow the pool.
      expect(await escrowOf(a, "koperasi_escrow")).toBe(
        fromUnits(await flow.idleCash(a.pool)),
      );
      expect(await escrowOf(a, "koperasi_escrow")).toBe(CASH - AMOUNT);
      expect(await escrowOf(a, "koperasi")).toBe(AMOUNT);
      expect(await escrowOf(b, "koperasi_escrow")).toBe(CASH);
      await assertLedgerConsistent(flow.t.db);
    });

    it("queues a disbursement that reverted for the pause again once the pool is unpaused", async () => {
      const { applied } = await flow.approvedLoan("ps-resume");
      const agreed = await flow.t.call(
        applied.did,
        "POST",
        appBase(applied, "/terms"),
        { agree: true, askedForOtherFees: false },
      );
      expect(agreed.status).toBe(202);
      // The pause comes after the terms were confirmed: the disbursement reverts.
      await pausePool(applied);
      expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
      expect(await flow.dbStatus(applied)).toBe("approved");

      await unpausePool(applied);
      const jobs = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(
          and(
            eq(relayerJobs.applicationId, applied.applicationId),
            eq(relayerJobs.kind, "disburse"),
          ),
        );
      expect(jobs.map((j) => j.status).sort()).toEqual(["queued", "reverted"]);
      const [entry] = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "loan.disbursement_retried"));
      expect(entry).toMatchObject({
        objectId: applied.applicationId,
        actorUserId: null,
      });
      await flow.drainAll();
      expect(await flow.dbStatus(applied)).toBe("active");
      // Paid out once the pool ran again: the escrow mirrors the pool's cash.
      expect(await escrowOf(applied, "koperasi_escrow")).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });

    it("keeps a manual payment and the QRIS split going while the pool is paused", async () => {
      const { applied } = await flow.activeLoan("ps-pay");
      const loan = await flow.loanOf(applied);
      const installment = fromUnits(loan.weeklyInstallment);
      await pausePool(applied);
      expect(await isPaused(applied.pool)).toBe(true);

      const day = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
      expect(day.status).toBe(200);
      expect(await json(day)).toMatchObject({
        loans: 1,
        repaymentsQueued: 1,
        failed: [],
      });
      await flow.drainAll();
      const afterSplit = (await flow.loanOf(applied)).paid;
      expect(afterSplit).toBeGreaterThan(0n);

      const paid = await flow.t.call(
        applied.did,
        "POST",
        `/loans/${applied.applicationId}/payments`,
        { amount: installment },
      );
      expect(paid.status).toBe(202);
      await flow.drainAll();
      expect((await flow.loanOf(applied)).paid).toBe(
        afterSplit + toUnits(installment),
      );

      expect(await isPaused(applied.pool)).toBe(true);
      await assertLedgerConsistent(flow.t.db);
    });
  });
});
