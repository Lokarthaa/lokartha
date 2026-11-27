import { fromUnits, koperasiPoolAbi, toUnits } from "@lokartha/shared";
import { and, asc, eq } from "drizzle-orm";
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
import { loanIdOf } from "../chain/ids";
import { sha256Hex } from "../crypto";
import {
  auditLog,
  collectionCaseEvents,
  collectionCases,
  fiatAccounts,
  notificationsOutbox,
  preparedApprovals,
  relayerJobs,
  signedApprovals,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { runCollections } from "../services/collections";
import type { SimDayResult } from "../services/sim-day";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  CHAIN_STATUS,
  createLoanFlow,
  json,
  type LoanFlow,
  type PreparedBody,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const REASON = "Usaha terdampak banjir, butuh jadwal yang lebih ringan";

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

describe.skipIf(skip)("restructure, default and write-down", () => {
  let chain: TestChain;
  let flow: LoanFlow;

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
  beforeEach(async () => {
    snapshot = await chainRpc("evm_snapshot", []);
    await flow.t.reset();
  });
  afterEach(async () => {
    await chainRpc("evm_revert", [snapshot]);
  });
  const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      flow.clients.public.request as unknown as (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });

  const today = (): string =>
    new Date(flow.t.clock.nowMs()).toISOString().slice(0, 10);
  const runDay = async (): Promise<SimDayResult> => {
    const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
    expect(response.status).toBe(200);
    return json<SimDayResult>(response);
  };
  const nextDay = async (): Promise<SimDayResult> => {
    const response = await flow.t.call(
      ADMIN_DID,
      "POST",
      "/admin/sim/advance?runDay=true",
      { days: 1 },
    );
    expect(response.status).toBe(200);
    const [day] = (await json<{ days: SimDayResult[] }>(response)).days;
    if (!day) throw new Error("no day ran");
    return day;
  };
  const restructureBody = (newWeeks = 6) => ({ newWeeks, reason: REASON });
  const prepared = async (
    applied: Applied,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<PreparedBody> => {
    const response = await flow.prepareAction(applied, action, body);
    expect(response.status).toBe(200);
    return json<PreparedBody>(response);
  };
  const caseOf = async (applied: Applied) => {
    const [row] = await flow.t.db
      .select()
      .from(collectionCases)
      .where(eq(collectionCases.applicationId, applied.applicationId));
    return row;
  };
  const events = async (applied: Applied) => {
    const row = await caseOf(applied);
    if (!row) return [];
    return flow.t.db
      .select()
      .from(collectionCaseEvents)
      .where(eq(collectionCaseEvents.caseId, row.id))
      .orderBy(
        asc(collectionCaseEvents.createdAt),
        asc(collectionCaseEvents.id),
      );
  };
  const auditActions = async (applied: Applied): Promise<string[]> =>
    (
      await flow.t.db
        .select({ action: auditLog.action, objectId: auditLog.objectId })
        .from(auditLog)
    )
      .filter((row) => row.objectId === applied.applicationId)
      .map((row) => row.action);
  const escrowOf = async (applied: Applied): Promise<number | undefined> =>
    (
      await flow.t.db
        .select()
        .from(fiatAccounts)
        .where(
          and(
            eq(fiatAccounts.ownerKind, "koperasi_escrow"),
            eq(fiatAccounts.koperasiId, applied.koperasiId),
          ),
        )
    )[0]?.balance;
  /** The signatures kept for restructure, default and write-down. */
  const recoverySignatures = async () =>
    (await flow.t.db.select().from(signedApprovals)).filter((row) =>
      ["Restructure", "MarkDefault", "WriteDown"].includes(row.action),
    );
  const remainingPrincipal = async (applied: Applied): Promise<bigint> => {
    const loan = await flow.loanOf(applied);
    return loan.principal - loan.principalRepaid - loan.writtenDown;
  };

  describe("Restructure", () => {
    it("refuses a loan that is not past due", async () => {
      const { applied } = await flow.activeLoan("rec-current");
      const response = await flow.prepareAction(
        applied,
        "Restructure",
        restructureBody(),
      );
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    });

    it("opens at 1 day past due", async () => {
      const { applied } = await flow.activeLoan("rec-bounds");
      // The first installment is due a week in: day 8 is 1 day past due.
      await flow.advanceDays(8);
      expect(
        (await flow.prepareAction(applied, "Restructure", restructureBody()))
          .status,
      ).toBe(200);
      await flow.recover(applied, "Restructure", restructureBody(4));
      expect(await flow.dbStatus(applied)).toBe("restructured");
    });

    it("stays open at 90 days past due and closes at 91", async () => {
      const late = await flow.activeLoan("rec-bounds-late");
      await flow.advanceDays(97);
      expect(
        (
          await flow.prepareAction(
            late.applied,
            "Restructure",
            restructureBody(),
          )
        ).status,
      ).toBe(200);
      await flow.advanceDays(1);
      const refused = await flow.prepareAction(
        late.applied,
        "Restructure",
        restructureBody(),
      );
      expect(refused.status).toBe(409);
      expect(await json(refused)).toEqual({ error: "INVALID_STATUS" });
    });

    it("refuses at signing when a payment cured the loan after the restructure was prepared", async () => {
      const { applied } = await flow.activeLoan("rec-cured");
      await flow.advanceDays(42);
      const ready = await prepared(applied, "Restructure", restructureBody(6));
      expect((await flow.loanOf(applied)).restructureCount).toBe(0);
      // Six installments are due by now: paying them all leaves nothing late.
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      const paid = await flow.t.call(
        applied.did,
        "POST",
        `/loans/${applied.applicationId}/payments`,
        { amount: installment * 6 },
      );
      expect(paid.status).toBe(202);
      await flow.drainAll();
      const dpd = await flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName: "daysPastDue",
        args: [loanIdOf(applied.applicationRef)],
      });
      expect(dpd).toBe(0n);

      const sent = await flow.signAction(applied, "Restructure", ready);
      expect(sent.status).toBe(409);
      expect(await json(sent)).toEqual({ error: "INVALID_STATUS" });
      expect(await recoverySignatures()).toHaveLength(0);
      expect(
        (await flow.t.db.select().from(relayerJobs)).filter(
          (job) => job.kind === "restructure",
        ),
      ).toHaveLength(0);
      expect((await flow.loanOf(applied)).restructureCount).toBe(0);
    });

    it("gives a loan 35 days past due a new schedule and resets its case", async () => {
      const { applied } = await flow.activeLoan("rec-35");
      await flow.advanceDays(42);
      const late = await runDay();
      expect(late.casesUpdated).toBe(1);
      // The day's split is paid before the term changes.
      await flow.drainAll();
      const before = await flow.loanOf(applied);
      expect(await caseOf(applied)).toMatchObject({
        stage: "restructure_option",
        daysPastDue: 35,
      });
      const notices = (await flow.t.db.select().from(notificationsOutbox))
        .length;

      await flow.recover(applied, "Restructure", restructureBody(6));

      const after = await flow.loanOf(applied);
      const due = before.totalDue - before.paid;
      expect(after).toMatchObject({
        status: CHAIN_STATUS.Restructured,
        restructureCount: 1,
        scheduleWeeks: 6,
        scheduleDue: due,
        paidSinceSchedule: 0n,
      });
      expect(after.weeklyInstallment).toBe(
        ceilDiv(ceilDiv(due, 6n), 100n) * 100n,
      );
      expect(after.weeklyInstallment).not.toBe(before.weeklyInstallment);
      expect(await flow.dbStatus(applied)).toBe("restructured");

      expect(await caseOf(applied)).toMatchObject({
        stage: "current",
        daysPastDue: 0,
        stageEnteredOn: today(),
      });
      const history = await events(applied);
      expect(history.at(-1)).toMatchObject({
        fromStage: "restructure_option",
        toStage: "current",
        daysPastDue: 0,
        simDay: today(),
      });
      // The reset tells no one.
      expect((await flow.t.db.select().from(notificationsOutbox)).length).toBe(
        notices,
      );
      expect(await auditActions(applied)).toContain("application.restructured");
    });

    it("keeps the written reason encrypted next to its hash and the new term", async () => {
      const { applied } = await flow.activeLoan("rec-reason");
      await flow.advanceDays(10);
      await prepared(applied, "Restructure", restructureBody(4));
      const [row] = await flow.t.db
        .select()
        .from(preparedApprovals)
        .where(eq(preparedApprovals.action, "Restructure"));
      expect(row?.reasonHash).toBe(sha256Hex(REASON));
      expect(row?.reasonEnc).toMatch(/^v1:/);
      expect(row?.reasonEnc).not.toContain(REASON);
      expect(row?.actionParams).toEqual({ newWeeks: 4 });
      expect(row?.commitment).toMatch(/^0x[0-9a-f]{64}$/);

      // Asking again for the same restructure hands out the same preparation.
      await prepared(applied, "Restructure", restructureBody(4));
      expect(
        await flow.t.db
          .select()
          .from(preparedApprovals)
          .where(eq(preparedApprovals.action, "Restructure")),
      ).toHaveLength(1);
      // Another term is another thing to sign.
      await prepared(applied, "Restructure", restructureBody(5));
      expect(
        await flow.t.db
          .select()
          .from(preparedApprovals)
          .where(eq(preparedApprovals.action, "Restructure")),
      ).toHaveLength(2);
    });

    it("needs a term of 2 to 12 weeks and a written reason", async () => {
      const { applied } = await flow.activeLoan("rec-input");
      await flow.advanceDays(10);
      const refused = async (body?: Record<string, unknown>) =>
        (await flow.prepareAction(applied, "Restructure", body)).status;
      expect(await refused()).toBe(400);
      expect(await refused({ reason: REASON })).toBe(400);
      expect(await refused({ newWeeks: 6 })).toBe(400);
      expect(await refused({ newWeeks: 1, reason: REASON })).toBe(400);
      expect(await refused({ newWeeks: 13, reason: REASON })).toBe(400);
      expect(await refused({ newWeeks: 2.5, reason: REASON })).toBe(400);
      expect(await refused({ newWeeks: 6, reason: "pendek" })).toBe(400);
      expect(await refused({ newWeeks: 6, reason: REASON, amount: 1 })).toBe(
        400,
      );
      expect(await refused({ newWeeks: 2, reason: REASON })).toBe(200);
      expect(await refused({ newWeeks: 12, reason: REASON })).toBe(200);
    });

    it("refuses a third restructure", async () => {
      const { applied } = await flow.activeLoan("rec-third");
      for (const count of [1, 2]) {
        await flow.advanceDays(10);
        await flow.recover(applied, "Restructure", restructureBody(2));
        expect((await flow.loanOf(applied)).restructureCount).toBe(count);
      }
      await flow.advanceDays(10);
      expect((await flow.loanOf(applied)).restructureCount).toBe(2);
      const response = await flow.prepareAction(
        applied,
        "Restructure",
        restructureBody(2),
      );
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    });

    it("moves the case to current and reminds the borrower the day before the new schedule's first installment", async () => {
      const { applied } = await flow.activeLoan("rec-schedule");
      await flow.advanceDays(42);
      await runDay();
      await flow.recover(applied, "Restructure", restructureBody(4));

      // The new first installment falls due a week after the restructure.
      for (let day = 1; day <= 5; day++) {
        expect(await nextDay()).toMatchObject({ notificationsWritten: 0 });
        expect(await caseOf(applied)).toMatchObject({
          stage: "current",
          daysPastDue: 0,
        });
      }
      expect(await nextDay()).toMatchObject({ notificationsWritten: 1 });
      const reminders = await flow.t.db
        .select()
        .from(notificationsOutbox)
        .where(eq(notificationsOutbox.kind, "reminder_due_tomorrow"));
      expect(reminders).toHaveLength(1);
      expect(reminders[0]).toMatchObject({
        applicationId: applied.applicationId,
        simDay: today(),
        payload: { stage: "current", daysPastDue: 0 },
      });
    });
  });

  describe("MarkDefault", () => {
    it("refuses a loan 90 days past due, and marks one 91 days past due", async () => {
      const { applied } = await flow.activeLoan("rec-default");
      await flow.advanceDays(97);
      const refused = await flow.prepareAction(applied, "MarkDefault");
      expect(refused.status).toBe(409);
      expect(await json(refused)).toEqual({ error: "INVALID_STATUS" });

      await flow.advanceDays(1);
      await flow.recover(applied, "MarkDefault");

      expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.Defaulted);
      expect(await flow.dbStatus(applied)).toBe("defaulted");
      expect(await auditActions(applied)).toContain("application.defaulted");
    });

    it("takes no reason, term or amount", async () => {
      const { applied } = await flow.activeLoan("rec-default-body");
      await flow.advanceDays(98);
      for (const body of [{ reason: REASON }, { amount: 1 }, { newWeeks: 4 }]) {
        expect(
          (await flow.prepareAction(applied, "MarkDefault", body)).status,
        ).toBe(400);
      }
    });

    it("refuses at signing when a payment brought the loan back under 90 days", async () => {
      const { applied } = await flow.activeLoan("rec-cured");
      await flow.advanceDays(98);
      const ready = await prepared(applied, "MarkDefault");
      // Four installments paid: the oldest unpaid one is now the fifth.
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      const paid = await flow.t.call(
        applied.did,
        "POST",
        `/loans/${applied.applicationId}/payments`,
        { amount: installment * 4 },
      );
      expect(paid.status).toBe(202);
      await flow.drainAll();

      const sent = await flow.signAction(applied, "MarkDefault", ready);
      expect(sent.status).toBe(409);
      expect(await json(sent)).toEqual({ error: "INVALID_STATUS" });
      expect(await recoverySignatures()).toHaveLength(0);
      expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.Active);
    });
  });

  describe("WriteDown", () => {
    it("is for a defaulted loan only", async () => {
      const { applied } = await flow.activeLoan("rec-write-active");
      const response = await flow.prepareAction(applied, "WriteDown", {
        amount: 1_000,
      });
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    });

    it("refuses more than the remaining principal, and writes part of it off", async () => {
      const { applied, principal } = await flow.activeLoan("rec-write");
      await flow.defaultLoan(applied);

      const over = await flow.prepareAction(applied, "WriteDown", {
        amount: principal + 1,
      });
      expect(over.status).toBe(409);
      expect(await json(over)).toEqual({ error: "INVALID_STATUS" });
      for (const amount of [0, -5, 1.5]) {
        expect(
          (await flow.prepareAction(applied, "WriteDown", { amount })).status,
        ).toBe(400);
      }
      expect(
        (
          await flow.prepareAction(applied, "WriteDown", {
            amount: 1_000,
            newWeeks: 4,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await flow.prepareAction(applied, "WriteDown", {
            amount: 1_000,
            reason: REASON,
          })
        ).status,
      ).toBe(400);

      const part = 500_000;
      await flow.recover(applied, "WriteDown", { amount: part });

      const loan = await flow.loanOf(applied);
      expect(loan.status).toBe(CHAIN_STATUS.WrittenOff);
      expect(loan.writtenDown).toBe(toUnits(part));
      expect(await remainingPrincipal(applied)).toBe(toUnits(principal - part));
      expect(await flow.dbStatus(applied)).toBe("written_off");
      expect(await auditActions(applied)).toContain("application.written_down");

      // The case is closed out of the staff's list, by an event.
      expect(await caseOf(applied)).toMatchObject({ stage: "written_off" });
      expect((await events(applied)).at(-1)).toMatchObject({
        toStage: "written_off",
        simDay: today(),
      });
      const listed = await flow.t.call(
        applied.officerDid,
        "GET",
        `/koperasi/${applied.koperasiId}/collections`,
      );
      expect(listed.status).toBe(200);
      expect(await json(listed)).toEqual({ cases: [] });
      // No money moved: the escrow still equals the pool's idle cash.
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );

      // What is left can still be written down, and no more than that.
      const rest = principal - part;
      const tooMuch = await flow.prepareAction(applied, "WriteDown", {
        amount: rest + 1,
      });
      expect(tooMuch.status).toBe(409);
      await flow.recover(applied, "WriteDown", { amount: rest });
      expect(await remainingPrincipal(applied)).toBe(0n);
      expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.WrittenOff);
    });

    it("refuses at signing an amount that a write-down in between left too large", async () => {
      const { applied, principal } = await flow.activeLoan("rec-write-twice");
      await flow.defaultLoan(applied);
      // 80% is prepared; then 50% is written down and confirmed.
      const large = await prepared(applied, "WriteDown", {
        amount: (principal * 8) / 10,
      });
      await flow.recover(applied, "WriteDown", { amount: principal / 2 });
      expect(await remainingPrincipal(applied)).toBe(toUnits(principal / 2));

      const sent = await flow.signAction(applied, "WriteDown", large);
      expect(sent.status).toBe(409);
      expect(await json(sent)).toEqual({ error: "INVALID_STATUS" });
      expect(await remainingPrincipal(applied)).toBe(toUnits(principal / 2));
      // Only the first write-down was signed.
      expect(
        (await recoverySignatures()).filter(
          (row) => row.action === "WriteDown",
        ),
      ).toHaveLength(1);
      expect(
        (await flow.t.db.select().from(relayerJobs)).filter(
          (job) => job.kind === "writeDown",
        ),
      ).toHaveLength(1);
    });

    it("still records a payment after the write-off", async () => {
      const { applied } = await flow.activeLoan("rec-write-paid");
      await flow.defaultLoan(applied);
      await flow.recover(applied, "WriteDown", { amount: 500_000 });
      const before = await flow.loanOf(applied);

      const amount = 100_000;
      const paid = await flow.t.call(
        applied.did,
        "POST",
        `/loans/${applied.applicationId}/payments`,
        { amount },
      );
      expect(paid.status).toBe(202);
      await flow.drainAll();

      const after = await flow.loanOf(applied);
      expect(after.paid).toBe(before.paid + toUnits(amount));
      expect(after.status).toBe(CHAIN_STATUS.WrittenOff);
      expect(await flow.dbStatus(applied)).toBe("written_off");
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });
  });

  describe("a simulated day that lists a loan before a recovery confirms", () => {
    /**
     * Runs the collections of today with a database whose first transaction
     * waits for `between`: the loans are listed by then, so what `between`
     * confirms is what the list could not know.
     */
    const collectionsAfter = async (between: () => Promise<void>) => {
      const db = flow.t.db;
      let waited = false;
      const racing = new Proxy(db, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "transaction") return value;
          return async (...args: unknown[]) => {
            if (!waited) {
              waited = true;
              await between();
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const nowMs = flow.t.clock.nowMs();
      return runCollections(
        { db: racing, client: flow.clients.public },
        {
          day: today(),
          dayNumber: Math.floor(nowMs / 86_400_000),
        },
      );
    };

    it("keeps a case written off closed when the write-down confirms in between", async () => {
      const { applied, principal } = await flow.activeLoan("rec-race-written");
      await flow.defaultLoan(applied);
      await runDay();
      expect(await caseOf(applied)).toMatchObject({ stage: "default_ready" });
      const notices = (await flow.t.db.select().from(notificationsOutbox))
        .length;

      const outcome = await collectionsAfter(() =>
        flow.recover(applied, "WriteDown", { amount: principal / 2 }),
      );

      expect(outcome).toEqual({
        casesUpdated: 0,
        notificationsWritten: 0,
        failed: [],
      });
      expect(await flow.dbStatus(applied)).toBe("written_off");
      expect(await caseOf(applied)).toMatchObject({ stage: "written_off" });
      expect((await events(applied)).at(-1)).toMatchObject({
        toStage: "written_off",
      });
      expect((await flow.t.db.select().from(notificationsOutbox)).length).toBe(
        notices,
      );
    });

    it("keeps a restructured case current when the restructure confirms in between", async () => {
      const { applied } = await flow.activeLoan("rec-race-restructured");
      await flow.advanceDays(42);
      await runDay();
      await flow.drainAll();
      expect(await caseOf(applied)).toMatchObject({
        stage: "restructure_option",
      });
      const notices = (await flow.t.db.select().from(notificationsOutbox))
        .length;

      const outcome = await collectionsAfter(() =>
        flow.recover(applied, "Restructure", restructureBody(6)),
      );

      expect(outcome.failed).toEqual([]);
      expect(outcome.notificationsWritten).toBe(0);
      expect(await flow.dbStatus(applied)).toBe("restructured");
      expect(await caseOf(applied)).toMatchObject({
        stage: "current",
        daysPastDue: 0,
      });
      expect((await flow.t.db.select().from(notificationsOutbox)).length).toBe(
        notices,
      );
    });
  });

  describe("who may sign", () => {
    it("refuses a signature of another wallet, and a prepared nonce twice", async () => {
      const { applied } = await flow.activeLoan("rec-signer");
      await flow.advanceDays(10);
      const ready = await prepared(applied, "Restructure", restructureBody(4));

      // A stranger's key, and the manager's: bound to another user.
      for (const key of [generatePrivateKey(), applied.managerKey]) {
        const refused = await flow.signAction(
          applied,
          "Restructure",
          ready,
          key,
        );
        expect(refused.status).toBe(422);
        expect(await json(refused)).toEqual({
          error: "APPROVAL_SIGNER_MISMATCH",
        });
      }
      expect(await recoverySignatures()).toHaveLength(0);
      expect(
        (await flow.t.db.select().from(relayerJobs)).filter(
          (job) => job.kind === "restructure",
        ),
      ).toHaveLength(0);

      const first = await flow.signAction(applied, "Restructure", ready);
      expect(first.status).toBe(202);
      const again = await flow.signAction(applied, "Restructure", ready);
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "APPROVAL_USED" });
      expect(
        (await flow.t.db.select().from(relayerJobs)).filter(
          (job) => job.kind === "restructure",
        ),
      ).toHaveLength(1);
    });

    it("keeps the three actions from anyone who is not an officer of the koperasi", async () => {
      const { applied } = await flow.activeLoan("rec-staff");
      await flow.advanceDays(98);
      const path = (action: string): string =>
        `/applications/${applied.applicationId}/approvals/${action}/prepare`;
      for (const did of [
        applied.managerDid,
        applied.supervisorDid,
        applied.did,
      ]) {
        for (const [action, body] of [
          ["Restructure", restructureBody()],
          ["MarkDefault", undefined],
          ["WriteDown", { amount: 1_000 }],
        ] as const) {
          const response = await flow.t.call(did, "POST", path(action), body);
          expect(response.status, `${did} ${action}`).toBe(404);
        }
      }
    });
  });
});
