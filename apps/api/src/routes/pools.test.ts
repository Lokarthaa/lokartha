import {
  fromUnits,
  generatePersona,
  JobQueuedWhenSigned,
  koperasiPoolAbi,
  PERSONA_IDS,
  type PoolHistoryItem,
  PoolTransparency,
  ProofBinding,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  type Address,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  keccak256,
  stringToBytes,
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
import { loanIdOf } from "../chain/ids";
import {
  poolChanges,
  poolPauseEvents,
  poolRecoveries,
  relayerJobs,
} from "../db/schema";
import { ADMIN_DID, seedBorrowerMember, seedKoperasi } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  createLoanFlow,
  DEFAULT_CASH,
  json,
  type LoanFlow,
  type PoolSetup,
  type PreparedBody,
} from "../test/loan-flow";
import { poolPauser } from "../test/pool-pause";
import { signRaw } from "../test/withdrawal-signing";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const CASH = 100_000_000;
const WITHDRAWAL = 4_000_000;
const CHAIN_STATUS_NAMES: Record<number, string> = {
  6: "Active",
  7: "Restructured",
  8: "Repaid",
  9: "Defaulted",
  10: "WrittenOff",
};
const GRADES = ["A", "B", "C"];
const hashOf = (seed: string): Hex => keccak256(stringToBytes(seed));

describe.skipIf(skip)("GET /pools/:koperasiId", { timeout: 180_000 }, () => {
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
  // Each test gets the chain, and the clock, as it was.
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

  const call = (did: string | null, koperasiId: string, query = "") =>
    flow.t.call(did, "GET", `/pools/${koperasiId}${query}`);
  const read = async (
    did: string,
    koperasiId: string,
    query = "",
  ): Promise<PoolTransparency> => {
    const response = await call(did, koperasiId, query);
    expect(response.status).toBe(200);
    return PoolTransparency.parse(await response.json());
  };

  /** A funded pool: the cash is deposited through the routes. */
  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`tp-${++counter}`);
    await flow.deposit(setup, CASH, `tp-cash-${counter}`);
    return setup;
  }

  /** The manager and the supervisor request a withdrawal and the relayer sends it: it waits in the pool. */
  async function pendingWithdrawal(s: PoolSetup, amount: number) {
    const created = await flow.t.call(
      s.managerDid,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount },
    );
    expect(created.status).toBe(201);
    const { id } = await json<{ id: string }>(created);
    for (const [did, key] of [
      [s.managerDid, s.managerKey],
      [s.supervisorDid, s.supervisorKey],
    ] as const) {
      const base = `/koperasi/${s.koperasiId}/withdrawals/${id}`;
      const prepared = await flow.t.call(did, "POST", `${base}/prepare`);
      expect(prepared.status).toBe(200);
      const body = await json<PreparedBody>(prepared);
      const signed = await flow.t.call(did, "POST", `${base}/sign`, {
        nonce: body.nonce,
        signature: await signRaw(key, body),
      });
      expect(signed.status).toBe(202);
      JobQueuedWhenSigned.parse(await signed.json());
    }
    await flow.drainAll();
  }

  /** A job the chain confirmed, as the relayer leaves it. */
  async function confirmedJob(
    s: PoolSetup,
    kind: string,
    key: string,
  ): Promise<{ id: string; txHash: Hex }> {
    const txHash = hashOf(key);
    const [row] = await flow.t.admin
      .insert(relayerJobs)
      .values({
        kind,
        idempotencyKey: key,
        sender: "relayer",
        toAddress: s.governance,
        functionName: kind,
        abiRef: "governance",
        args: [],
        koperasiId: s.koperasiId,
      })
      .returning({ id: relayerJobs.id });
    if (!row) throw new Error("no job");
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "confirmed", txHash, receipt: {} })
      .where(eq(relayerJobs.id, row.id));
    return { id: row.id, txHash };
  }

  async function payInstallment(applied: Applied): Promise<number> {
    const installment = fromUnits(
      (await flow.loanOf(applied)).weeklyInstallment,
    );
    const paid = await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: installment },
    );
    expect(paid.status).toBe(202);
    await flow.drainAll();
    return installment;
  }

  describe("the figures", () => {
    it("equal what the chain holds, for a loan that was paid", async () => {
      const { applied } = await flow.activeLoan("tp-fig");
      await payInstallment(applied);
      const first = await read(applied.officerDid, applied.koperasiId);
      const chainLoan = await flow.loanOf(applied);
      const idle = await flow.idleCash(applied.pool);
      const outstanding = await flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName: "outstandingPrincipal",
      });
      const pending = await flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName: "pendingWithdrawals",
      });
      const interest = chainLoan.paid - chainLoan.principalRepaid;
      expect(interest).toBeGreaterThan(0n);
      expect(first.figures).toEqual({
        idleCash: Number(idle / 100n),
        idleCashUnits: idle.toString(),
        outstandingPrincipal: Number(outstanding / 100n),
        outstandingPrincipalUnits: outstanding.toString(),
        pendingWithdrawals: fromUnits(pending),
        pendingWithdrawalsUnits: pending.toString(),
        totalWrittenDown: 0,
        totalWrittenDownUnits: "0",
        interestReceived: Number(interest / 100n),
        interestReceivedUnits: interest.toString(),
        serviceFee: 0,
        paused: false,
        globalPaused: false,
      });
    });

    it("count what was written down, and the interest of a loan in default", async () => {
      const { applied, principal } = await flow.activeLoan("tp-wd");
      await flow.defaultLoan(applied);
      await flow.recover(applied, "WriteDown", { amount: principal / 2 });
      const written = await read(applied.managerDid, applied.koperasiId);
      const after = await flow.loanOf(applied);
      expect(after.writtenDown).toBe(toUnits(principal / 2));
      expect(written.figures.totalWrittenDown).toBe(principal / 2);
      expect(written.figures.totalWrittenDownUnits).toBe(
        after.writtenDown.toString(),
      );
      expect(written.figures.interestReceivedUnits).toBe(
        (after.paid - after.principalRepaid).toString(),
      );
    });

    it("show the pending withdrawal", async () => {
      const s = await funded();
      await pendingWithdrawal(s, WITHDRAWAL);
      const view = await read(s.supervisorDid, s.koperasiId);
      expect(view.figures.pendingWithdrawals).toBe(WITHDRAWAL);
      expect(view.figures.pendingWithdrawalsUnits).toBe(
        toUnits(WITHDRAWAL).toString(),
      );
      expect(view.figures.paused).toBe(false);
      expect(view.loans).toEqual([]);
    });

    it("show the pool's own pause", async () => {
      const s = await funded();
      const pauser = poolPauser(chain, flow.clients.public);
      await pauser.pause(s.pool);
      expect((await read(s.officerDid, s.koperasiId)).figures).toMatchObject({
        paused: true,
        globalPaused: false,
      });
      await pauser.unpause(s.pool);
      expect((await read(s.officerDid, s.koperasiId)).figures).toMatchObject({
        paused: false,
        globalPaused: false,
      });
    });
  });

  describe("the loans", () => {
    it("carry the short ref, grade, principal, tenor, status and days past due, and nothing else", async () => {
      const { applied, principal } = await flow.activeLoan("tp-loans");
      await flow.advanceDays(14);
      const response = await call(applied.managerDid, applied.koperasiId);
      const raw = (await response.json()) as { loans: unknown[] };
      const view = PoolTransparency.parse(raw);
      const chainLoan = await flow.loanOf(applied);
      const days = await flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName: "daysPastDue",
        args: [loanIdOf(applied.applicationRef)],
      });
      const onChain = await flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName: "getLoan",
        args: [loanIdOf(applied.applicationRef)],
      });
      expect(raw.loans).toHaveLength(1);
      expect(view.loans).toEqual([
        {
          ref: loanIdOf(applied.applicationRef).slice(2, 10),
          grade: GRADES[onChain.grade],
          principal,
          tenorWeeks: chainLoan.termWeeks,
          status: CHAIN_STATUS_NAMES[chainLoan.status],
          daysPastDue: Number(days),
        },
      ]);
      expect(Number(days)).toBeGreaterThan(0);
      expect(Object.keys(raw.loans[0] as object).sort()).toEqual([
        "daysPastDue",
        "grade",
        "principal",
        "ref",
        "status",
        "tenorWeeks",
      ]);
    });

    it("leave out an application that was not paid out", async () => {
      const { applied } = await flow.approvedLoan("tp-approved");
      const view = await read(applied.officerDid, applied.koperasiId);
      expect(view.loans).toEqual([]);
    });
  });

  describe("the history", () => {
    interface World {
      applied: Applied;
      installment: number;
      principal: number;
      jobs: Record<string, Hex>;
    }

    /** Every kind of event: real ones through the routes, the others as the relayer leaves them. */
    async function world(): Promise<World> {
      const { applied, principal } = await flow.activeLoan("tp-hist");
      const installment = await payInstallment(applied);
      await pendingWithdrawal(applied, WITHDRAWAL);
      const manager = await flow.t.userId(applied.managerDid);
      const now = Date.now();
      const at = (seconds: number): Date => new Date(now + seconds * 1000);
      const executed = await confirmedJob(applied, "executeChange", "tp-ch-x");
      const proposed = await confirmedJob(applied, "proposeChange", "tp-ch-p");
      const replaced = await confirmedJob(applied, "proposeChange", "tp-ch-r");
      await flow.t.admin.insert(poolChanges).values([
        {
          koperasiId: applied.koperasiId,
          kind: "SetParams",
          params: { maxLoanBps: 5000 },
          payload: "0x",
          changeId: hashOf("tp-change-1"),
          status: "executed",
          proposedBy: manager,
          proposeJobId: proposed.id,
          executeJobId: executed.id,
          updatedAt: at(10),
        },
        // Not on chain yet, or replaced before it was: never listed.
        {
          koperasiId: applied.koperasiId,
          kind: "SetParams",
          params: {},
          payload: "0x",
          status: "signing",
          proposedBy: manager,
          updatedAt: at(11),
        },
        {
          koperasiId: applied.koperasiId,
          kind: "SetParams",
          params: {},
          payload: "0x",
          status: "superseded",
          proposedBy: manager,
          updatedAt: at(11),
        },
        // On chain and replaced since: listed with how it ended.
        {
          koperasiId: applied.koperasiId,
          kind: "SetOffRamp",
          params: {},
          payload: "0x",
          changeId: hashOf("tp-change-2"),
          status: "superseded",
          proposedBy: manager,
          proposeJobId: replaced.id,
          updatedAt: at(12),
        },
      ]);
      const cancel = await confirmedJob(applied, "cancelRecovery", "tp-rc");
      await flow.t.admin.insert(poolRecoveries).values({
        koperasiId: applied.koperasiId,
        newSigners: { officers: [], managers: [], supervisors: [] },
        oldSigners: [],
        calldataHash: hashOf("tp-rec-calldata"),
        recoveryId: hashOf("tp-rec"),
        status: "cancelled",
        executableAt: at(100),
        proposedBy: manager,
        txHash: hashOf("tp-rec-tx"),
        cancelJobId: cancel.id,
        updatedAt: at(20),
      });
      await flow.t.admin.insert(poolRecoveries).values({
        koperasiId: applied.koperasiId,
        newSigners: { officers: [], managers: [], supervisors: [] },
        oldSigners: [],
        calldataHash: hashOf("tp-rec2-calldata"),
        recoveryId: hashOf("tp-rec-2"),
        status: "rejected",
        executableAt: at(100),
        proposedBy: manager,
        txHash: hashOf("tp-rec-2-tx"),
        updatedAt: at(21),
      });
      await flow.t.admin.insert(poolPauseEvents).values([
        {
          scope: "pool",
          koperasiId: applied.koperasiId,
          action: "pause",
          calldataHash: hashOf("tp-p1-calldata"),
          status: "confirmed",
          txHash: hashOf("tp-pause-1"),
          preparedBy: manager,
          // The simulated clock may run far ahead: it is not the timeline.
          confirmedAt: at(30 + 14 * 86_400),
          recordedAt: at(30),
        },
        {
          scope: "global",
          action: "unpause",
          calldataHash: hashOf("tp-p2-calldata"),
          status: "confirmed",
          txHash: hashOf("tp-pause-2"),
          preparedBy: manager,
          confirmedAt: at(40),
          recordedAt: at(40),
        },
        // A global pause from before the pool existed is not its history.
        {
          scope: "global",
          action: "pause",
          calldataHash: hashOf("tp-p4-calldata"),
          status: "confirmed",
          txHash: hashOf("tp-pause-0"),
          preparedBy: manager,
          confirmedAt: at(-86_400),
          recordedAt: at(-86_400),
        },
        // Prepared and never confirmed: not an event.
        {
          scope: "pool",
          koperasiId: applied.koperasiId,
          action: "unpause",
          calldataHash: hashOf("tp-p3-calldata"),
          status: "prepared",
          preparedBy: manager,
        },
      ]);
      return {
        applied,
        installment,
        principal,
        jobs: {
          change: executed.txHash,
          replaced: replaced.txHash,
          recovery: cancel.txHash,
        },
      };
    }

    const confirmedHashes = async (): Promise<Set<string>> =>
      new Set(
        (await flow.t.db.select().from(relayerJobs))
          .filter((job) => job.status === "confirmed")
          .map((job) => job.txHash as string),
      );
    const find = (
      history: PoolHistoryItem[],
      kind: string,
      status?: string,
    ): PoolHistoryItem => {
      const found = history.find(
        (entry) =>
          entry.kind === kind &&
          (status === undefined || entry.status === status),
      );
      if (!found) throw new Error(`no ${kind} ${status ?? ""} in the history`);
      return found;
    };

    it("lists deposits, disbursements, payments, withdrawals, changes, recoveries and pauses, newest first, with their hashes", async () => {
      const w = await world();
      const { history } = await read(
        w.applied.officerDid,
        w.applied.koperasiId,
      );
      const hashes = await confirmedHashes();

      expect(history.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(
        expect.arrayContaining([
          "deposit:settled",
          "disbursement:confirmed",
          "repayment:settled",
          "withdrawal:requested",
          "change:executed",
          "change:superseded",
          "recovery:cancelled",
          "recovery:rejected",
          "pause:confirmed",
          "unpause:confirmed",
        ]),
      );
      // Only what was on chain is listed: no signing change, none replaced before it was proposed, no prepared pause, no global pause from before the pool.
      expect(history).toHaveLength(10);
      const times = history.map((entry) => Date.parse(entry.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));

      expect(find(history, "deposit")).toMatchObject({ amount: DEFAULT_CASH });
      expect(find(history, "disbursement")).toMatchObject({
        amount: w.principal,
      });
      expect(find(history, "repayment")).toMatchObject({
        amount: w.installment,
        detail: "va",
      });
      expect(find(history, "withdrawal")).toMatchObject({
        amount: WITHDRAWAL,
      });
      expect(find(history, "change", "executed")).toMatchObject({
        detail: "SetParams",
        txHash: w.jobs.change,
      });
      expect(find(history, "change", "superseded")).toMatchObject({
        detail: "SetOffRamp",
        txHash: w.jobs.replaced,
      });
      expect(find(history, "recovery", "cancelled")).toMatchObject({
        txHash: w.jobs.recovery,
      });
      expect(find(history, "recovery", "rejected")).toMatchObject({
        txHash: hashOf("tp-rec-2-tx"),
      });
      expect(find(history, "pause")).toMatchObject({
        detail: "pool",
        txHash: hashOf("tp-pause-1"),
      });
      expect(find(history, "unpause")).toMatchObject({
        detail: "global",
        txHash: hashOf("tp-pause-2"),
      });
      // The money events show the hash of a transaction a job confirmed.
      for (const kind of [
        "deposit",
        "disbursement",
        "repayment",
        "withdrawal",
      ]) {
        const { txHash } = find(history, kind);
        expect(txHash).toBeDefined();
        expect(hashes.has(txHash as string)).toBe(true);
      }
      // A change or a recovery carries no amount.
      expect(find(history, "change", "executed").amount).toBeUndefined();
      expect(find(history, "recovery", "cancelled").amount).toBeUndefined();
    });

    it("lists a withdrawal by what became of it: requested, paid, cancelled, and not one that is still being signed", async () => {
      const s = await funded();
      const base = `/koperasi/${s.koperasiId}/withdrawals`;
      const ask = async (): Promise<string> => {
        const created = await flow.t.call(s.managerDid, "POST", base, {
          amount: WITHDRAWAL,
        });
        expect(created.status).toBe(201);
        return (await json<{ id: string }>(created)).id;
      };
      const sign = async (
        did: string,
        key: Hex,
        path: string,
      ): Promise<void> => {
        const prepared = await flow.t.call(did, "POST", `${path}/prepare`);
        expect(prepared.status).toBe(200);
        const body = await json<PreparedBody>(prepared);
        const signed = await flow.t.call(did, "POST", `${path}/sign`, {
          nonce: body.nonce,
          signature: await signRaw(key, body),
        });
        expect(signed.status).toBe(202);
      };
      const toPool = async (id: string): Promise<void> => {
        await sign(s.managerDid, s.managerKey, `${base}/${id}`);
        await sign(s.supervisorDid, s.supervisorKey, `${base}/${id}`);
      };
      const cancelled = await ask();
      const paid = await ask();
      await toPool(cancelled);
      await toPool(paid);
      await flow.drainAll();
      await sign(s.officerDid, s.officerKey, `${base}/${cancelled}/cancel`);
      await flow.drainAll();

      const waiting = await read(s.officerDid, s.koperasiId);
      expect(
        waiting.history
          .filter((entry) => entry.kind === "withdrawal")
          .map((entry) => entry.status)
          .sort(),
      ).toEqual(["cancelled", "requested"]);

      await flow.advanceDays(2);
      const day = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
      expect(day.status).toBe(200);
      await flow.drainAll();
      // One more, only asked for: not on chain, so not listed.
      await ask();

      const hashes = await confirmedHashes();
      const view = await read(s.officerDid, s.koperasiId);
      const items = view.history.filter((entry) => entry.kind === "withdrawal");
      expect(items.map((entry) => entry.status).sort()).toEqual([
        "cancelled",
        "paid",
      ]);
      for (const entry of items) {
        expect(entry.amount).toBe(WITHDRAWAL);
        expect(hashes.has(entry.txHash as string)).toBe(true);
      }
      expect(items[0]?.txHash).not.toBe(items[1]?.txHash);
    });

    it("holds the newest 100 and pages older ones with before", async () => {
      const w = await world();
      const manager = await flow.t.userId(w.applied.managerDid);
      const start = Date.now() - 3_600_000;
      await flow.t.admin.insert(poolPauseEvents).values(
        Array.from({ length: 105 }, (_, i) => ({
          scope: "pool" as const,
          koperasiId: w.applied.koperasiId,
          action: i % 2 === 0 ? ("pause" as const) : ("unpause" as const),
          calldataHash: hashOf(`tp-bulk-${i}-calldata`),
          status: "confirmed" as const,
          txHash: hashOf(`tp-bulk-${i}`),
          preparedBy: manager,
          // Older than the real events, a second apart.
          confirmedAt: new Date(start - i * 1000),
          recordedAt: new Date(start - i * 1000),
        })),
      );

      const first = await read(w.applied.officerDid, w.applied.koperasiId);
      expect(first.history).toHaveLength(100);
      const lastOfFirst = first.history.at(-1);
      expect(lastOfFirst).toBeDefined();
      const second = await read(
        w.applied.officerDid,
        w.applied.koperasiId,
        `?before=${encodeURIComponent(lastOfFirst?.at ?? "")}`,
      );
      const firstTimes = first.history.map((entry) => Date.parse(entry.at));
      const secondTimes = second.history.map((entry) => Date.parse(entry.at));
      // Every item of page two is older than the last of page one, newest first.
      expect(Math.max(...secondTimes)).toBeLessThan(Math.min(...firstTimes));
      expect(secondTimes).toEqual([...secondTimes].sort((a, b) => b - a));
      // 10 real events and 105 pauses in all.
      expect(first.history.length + second.history.length).toBe(115);
      expect(second.history).toHaveLength(15);
      expect(new Set(second.history.map((entry) => entry.txHash)).size).toBe(
        15,
      );

      const empty = await read(
        w.applied.officerDid,
        w.applied.koperasiId,
        `?before=${new Date(start - 200_000).toISOString()}`,
      );
      expect(empty.history).toEqual([]);
    });

    it("keeps a pause on the same timeline as everything else, whatever the simulated clock says", async () => {
      const s = await funded();
      await flow.advanceDays(14);
      const send = async (to: Address, data: Hex): Promise<Hex> => {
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
      for (const action of ["pause", "unpause"] as const) {
        const base = `/admin/koperasi/${s.koperasiId}/${action}`;
        const prepared = await flow.t.call(
          ADMIN_DID,
          "POST",
          `${base}/transaction`,
          {},
        );
        expect(prepared.status).toBe(200);
        const tx = await json<{ to: Address; data: Hex }>(prepared);
        const confirmed = await flow.t.call(ADMIN_DID, "POST", base, {
          txHash: await send(tx.to, tx.data),
        });
        expect(confirmed.status).toBe(200);
      }
      await flow.deposit(s, 1_000_000, `tp-late-${counter}`);

      const { history } = await read(s.officerDid, s.koperasiId);
      expect(history.map((entry) => `${entry.kind}:${entry.status}`)).toEqual([
        "deposit:settled",
        "unpause:confirmed",
        "pause:confirmed",
        "deposit:settled",
      ]);
      expect(history[0]?.amount).toBe(1_000_000);
    });

    it("pages with an opaque cursor without skipping or repeating items that share a time", async () => {
      const s = await funded();
      const manager = await flow.t.userId(s.managerDid);
      // 105 events at the very same time: a cut by time alone would lose some of them.
      const same = new Date(Date.now() - 3_600_000);
      await flow.t.admin.insert(poolPauseEvents).values(
        Array.from({ length: 105 }, (_, i) => ({
          scope: "pool" as const,
          koperasiId: s.koperasiId,
          action: i % 2 === 0 ? ("pause" as const) : ("unpause" as const),
          calldataHash: hashOf(`tp-same-${i}-calldata`),
          status: "confirmed" as const,
          txHash: hashOf(`tp-same-${i}`),
          preparedBy: manager,
          confirmedAt: same,
          recordedAt: same,
        })),
      );
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string =
          cursor === null ? "" : `?before=${encodeURIComponent(cursor)}`;
        const page = await read(s.officerDid, s.koperasiId, query);
        expect(page.history.length).toBeLessThanOrEqual(100);
        seen.push(...page.history.map((entry) => entry.txHash ?? entry.kind));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 5);
      expect(pages).toBe(2);
      // 105 pauses and the deposit, each once.
      expect(seen).toHaveLength(106);
      expect(new Set(seen).size).toBe(106);
    });

    it("refuses a before that is neither a time nor a cursor", async () => {
      const s = await funded();
      for (const query of [
        "?before=yesterday",
        "?before=",
        "?before=!!",
        "?other=1",
        // A well-formed cursor whose time no Date can hold.
        `?before=${Buffer.from(JSON.stringify([Number.MAX_SAFE_INTEGER, 0, null])).toString("base64url")}`,
      ]) {
        const response = await call(s.officerDid, s.koperasiId, query);
        expect(response.status).toBe(400);
      }
    });
  });

  describe("the reconciliation", () => {
    it("is null until a run exists, then the latest run and the open alarms", async () => {
      const s = await funded();
      expect(
        (await read(s.officerDid, s.koperasiId)).reconciliation,
      ).toBeNull();

      const ran = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/reconciliation/run",
        { koperasiId: s.koperasiId },
      );
      expect(ran.status).toBe(200);
      const clean = await read(s.officerDid, s.koperasiId);
      expect(clean.reconciliation).toEqual({
        status: "ok",
        simDay: new Date(flow.t.clock.nowMs()).toISOString().slice(0, 10),
        differenceUnits: "0",
        pendingJobs: 0,
        openAlarms: 0,
      });
    });
  });

  describe("who may read", () => {
    it("lets every active member of the koperasi in, whatever the role", async () => {
      const { applied } = await flow.activeLoan("tp-who");
      for (const did of [
        applied.did,
        applied.officerDid,
        applied.managerDid,
        applied.supervisorDid,
      ]) {
        expect((await call(did, applied.koperasiId)).status).toBe(200);
      }
    });

    it("gives everyone else a 404: a stranger, a member of another koperasi, a pending member, an admin, a malformed id", async () => {
      const s = await funded();
      const other = await seedKoperasi(flow.t, "tp-other");
      const pending = await flow.t.call(
        "did:privy:tp-pending",
        "POST",
        "/memberships",
        {
          koperasiId: s.koperasiId,
          businessProfile: {
            businessName: "Warung Baru",
            businessType: "grocery",
            address: "Jl. Baru No. 2",
          },
        },
      );
      expect(pending.status).toBe(201);
      for (const did of [
        "did:privy:tp-stranger",
        other.officerDid,
        other.managerDid,
        "did:privy:tp-pending",
        ADMIN_DID,
      ]) {
        const response = await call(did, s.koperasiId);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "NOT_FOUND" });
      }
      expect((await call(s.officerDid, "not-a-uuid")).status).toBe(404);
      expect((await call(s.officerDid, other.koperasiId)).status).toBe(404);
      expect((await call(null, s.koperasiId)).status).toBe(401);
    });

    it("asks a member of a koperasi with no pool to wait", async () => {
      const bare = await seedKoperasi(flow.t, "tp-bare");
      const response = await call(bare.officerDid, bare.koperasiId);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "POOL_NOT_READY" });
    });
  });

  describe("what it leaves out", () => {
    it("carries no persona name, NIK, address, account, phone number or wallet", async () => {
      const { applied: w } = await flow.activeLoan("tp-pii");
      await payInstallment(w);
      await pendingWithdrawal(w, WITHDRAWAL);
      const manager = await flow.t.userId(w.managerDid);
      const cancel = await confirmedJob(w, "cancelChange", "tp-pii-c");
      await flow.t.admin.insert(poolChanges).values({
        koperasiId: w.koperasiId,
        kind: "AddSigner",
        // What a real change keeps: a user id, never a wallet.
        params: { userId: manager, role: "manager" },
        payload: "0x",
        changeId: hashOf("tp-pii-change"),
        status: "cancelled",
        proposedBy: manager,
        cancelJobId: cancel.id,
      });
      const response = await call(w.officerDid, w.koperasiId);
      expect(response.status).toBe(200);
      const body = await response.json();
      PoolTransparency.parse(body);

      const offRamp = await flow.clients.public.readContract({
        address: w.governance,
        abi: poolGovernanceAbi,
        functionName: "offRamp",
      });
      const wallets = [w.officerKey, w.managerKey, w.supervisorKey].map(
        (key) => privateKeyToAccount(key).address,
      );
      const personas = PERSONA_IDS.map((id) => generatePersona(id));
      const nikOf = (index: number): string =>
        `3171${String(index).padStart(2, "0")}0101900${String(index).padStart(3, "0")}`;
      const secrets = [
        ...personas.flatMap((p) => [
          p.applicant.ekycName,
          p.statement.accountHolderName,
          p.statement.accountFingerprint,
          ...(p.qris ? [p.qris.merchantName] : []),
        ]),
        ...PERSONA_IDS.map((_, index) => nikOf(index)),
        "Warung Contoh",
        "Jl. Uji No. 1",
        "grocery",
        w.did,
        w.officerDid,
        w.managerDid,
        w.supervisorDid,
        w.applicationId,
        w.applicationRef,
        w.applicantRef,
        await flow.t.userId(w.did),
        manager,
        w.pool,
        w.governance,
        offRamp,
        ...wallets,
      ];
      const strings: string[] = [];
      const walk = (value: unknown): void => {
        if (typeof value === "string") strings.push(value);
        else if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === "object") {
          for (const [key, inner] of Object.entries(value)) {
            strings.push(key);
            walk(inner);
          }
        }
      };
      walk(body);
      expect(strings.length).toBeGreaterThan(20);
      const text = strings.join("\n").toLowerCase();
      for (const secret of secrets) {
        expect(text, `contains ${secret}`).not.toContain(secret.toLowerCase());
      }
      // Any 40-hex address, a phone number or a NIK, in any form.
      expect(text).not.toMatch(/0x[0-9a-f]{40}(?![0-9a-f])/);
      expect(text).not.toMatch(/(\+62|(?<![0-9a-z])08)\d{8,}/);
      expect(text).not.toMatch(/\b3171\d{12}\b/);
    });
  });

  describe("GET /applications/:id/proof-binding", () => {
    it("gives the borrower who owns the application its two references", async () => {
      const { applied } = await flow.approvedLoan("tp-bind");
      const response = await flow.t.call(
        applied.did,
        "GET",
        `/applications/${applied.applicationId}/proof-binding`,
      );
      expect(response.status).toBe(200);
      expect(ProofBinding.parse(await response.json())).toEqual({
        applicationRef: applied.applicationRef,
        applicantRef: applied.applicantRef,
      });
    });

    it("gives anyone else a 404: another borrower, staff, an admin, a stranger, a malformed id", async () => {
      const { applied } = await flow.approvedLoan("tp-bind-no");
      // Another active borrower of the same koperasi, with no application of their own here.
      const otherDid = "did:privy:tp-bind-other";
      await seedBorrowerMember(
        flow.t,
        applied.koperasiId,
        applied.managerDid,
        otherDid,
      );
      const path = `/applications/${applied.applicationId}/proof-binding`;
      for (const did of [
        otherDid,
        applied.officerDid,
        applied.managerDid,
        applied.supervisorDid,
        ADMIN_DID,
        "did:privy:tp-bind-stranger",
      ]) {
        const response = await flow.t.call(did, "GET", path);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "NOT_FOUND" });
      }
      expect(
        (
          await flow.t.call(
            applied.did,
            "GET",
            "/applications/nope/proof-binding",
          )
        ).status,
      ).toBe(404);
      expect((await flow.t.call(null, "GET", path)).status).toBe(401);
    });
  });
});
