import { CollectionList, fromUnits, NotificationList } from "@lokartha/shared";
import { and, asc, eq } from "drizzle-orm";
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
  applications,
  collectionCaseEvents,
  collectionCases,
  koperasiMembers,
  notificationsOutbox,
} from "../db/schema";
import { logger } from "../logger";
import type { SimDayResult } from "../services/sim-day";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import {
  type Applied,
  createLoanFlow,
  json,
  type LoanFlow,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
/** The contract's `LoanStatus.Defaulted`. */
const DEFAULTED = 9;

interface Advanced {
  days: SimDayResult[];
}
interface NotificationBody {
  id: string;
  applicationId: string;
  kind: string;
  simDay: string;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

describe.skipIf(skip)("collection cases and notifications", () => {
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
  /** Move one day on and run it. */
  const nextDay = async (): Promise<SimDayResult> => {
    const response = await flow.t.call(
      ADMIN_DID,
      "POST",
      "/admin/sim/advance?runDay=true",
      { days: 1 },
    );
    expect(response.status).toBe(200);
    const [day] = (await json<Advanced>(response)).days;
    if (!day) throw new Error("no day ran");
    return day;
  };
  const caseOf = async (applied: Applied) => {
    const [row] = await flow.t.db
      .select()
      .from(collectionCases)
      .where(eq(collectionCases.applicationId, applied.applicationId));
    return row;
  };
  /** Days on, one at a time, until the loan's case is `daysPastDue` days past due. */
  const advanceToDpd = async (
    applied: Applied,
    daysPastDue: number,
  ): Promise<void> => {
    for (let i = 0; i < 40; i++) {
      if (((await caseOf(applied))?.daysPastDue ?? 0) >= daysPastDue) return;
      await nextDay();
    }
    throw new Error(`never ${daysPastDue} days past due`);
  };
  const inbox = async (did: string, kind?: string) =>
    flow.t.db
      .select()
      .from(notificationsOutbox)
      .where(
        and(
          eq(notificationsOutbox.recipientUserId, await flow.t.userId(did)),
          kind === undefined ? undefined : eq(notificationsOutbox.kind, kind),
        ),
      )
      .orderBy(asc(notificationsOutbox.simDay));
  /** The loan's case history, oldest first. */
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
  it("opens a current case for a loan that is up to date", async () => {
    const { applied } = await flow.activeLoan("col-current");
    const result = await runDay();
    expect(result).toMatchObject({
      casesUpdated: 1,
      notificationsWritten: 0,
      failed: [],
    });
    expect(await caseOf(applied)).toMatchObject({
      stage: "current",
      daysPastDue: 0,
      stageEnteredOn: today(),
    });
    expect(await events(applied)).toMatchObject([
      { fromStage: null, toStage: "current", daysPastDue: 0, simDay: today() },
    ]);
  });

  it("reminds the borrower the day before an installment falls due, once", async () => {
    const { applied } = await flow.activeLoan("col-tomorrow");
    // The first installment is due a week after the schedule began.
    for (let day = 1; day <= 5; day++) {
      expect(await nextDay()).toMatchObject({ notificationsWritten: 0 });
    }
    const sixth = await nextDay();
    expect(sixth.notificationsWritten).toBe(1);
    const [reminder, ...more] = await inbox(
      applied.did,
      "reminder_due_tomorrow",
    );
    expect(more).toEqual([]);
    expect(reminder).toMatchObject({
      applicationId: applied.applicationId,
      simDay: today(),
      payload: {
        applicationId: applied.applicationId,
        daysPastDue: 0,
        stage: "current",
        message: expect.any(String),
      },
    });
    // The same day again writes nothing more.
    expect(await runDay()).toMatchObject({ notificationsWritten: 0 });
    expect(await inbox(applied.did, "reminder_due_tomorrow")).toHaveLength(1);
    // The officers are not reminded.
    expect(await inbox(applied.officerDid)).toEqual([]);
  });

  it("sends the borrower one overdue reminder a day for the first week, and the officers one visit task at day 8", async () => {
    const { applied } = await flow.activeLoan("col-field");
    await advanceToDpd(applied, 8);
    expect(await caseOf(applied)).toMatchObject({
      stage: "field_visit",
      daysPastDue: 8,
      stageEnteredOn: today(),
    });

    const overdue = await inbox(applied.did, "reminder_overdue");
    expect(overdue.map((row) => row.payload)).toMatchObject(
      [1, 2, 3, 4, 5, 6, 7].map((daysPastDue) => ({ daysPastDue })),
    );
    expect(new Set(overdue.map((row) => row.simDay)).size).toBe(7);

    const tasks = await inbox(applied.officerDid, "field_visit_task");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      applicationId: applied.applicationId,
      simDay: today(),
      payload: { daysPastDue: 8, stage: "field_visit" },
    });
    // Only the officers get the task.
    for (const did of [
      applied.managerDid,
      applied.supervisorDid,
      applied.did,
    ]) {
      expect(await inbox(did, "field_visit_task")).toEqual([]);
    }

    // A later day in the same stage adds no task.
    await nextDay();
    expect(await inbox(applied.officerDid, "field_visit_task")).toHaveLength(1);
    expect(await caseOf(applied)).toMatchObject({
      stage: "field_visit",
      daysPastDue: 9,
    });
  });

  it("writes nothing twice when the same day runs again", async () => {
    const { applied } = await flow.activeLoan("col-twice");
    await advanceToDpd(applied, 3);
    const outbox = () => flow.t.db.select().from(notificationsOutbox);
    const before = {
      notifications: (await outbox()).length,
      events: (await events(applied)).length,
      row: await caseOf(applied),
    };
    expect(before.notifications).toBeGreaterThan(0);

    for (let i = 0; i < 2; i++) {
      expect(await runDay()).toMatchObject({
        casesUpdated: 0,
        notificationsWritten: 0,
      });
    }
    expect((await outbox()).length).toBe(before.notifications);
    expect((await events(applied)).length).toBe(before.events);
    expect(await caseOf(applied)).toEqual(before.row);
  });

  it("carries no more than the loan, its days and its stage, and no names", async () => {
    const { applied } = await flow.activeLoan("col-payload");
    await advanceToDpd(applied, 8);
    const rows = await flow.t.db.select().from(notificationsOutbox);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row.payload as object).sort()).toEqual([
        "applicationId",
        "daysPastDue",
        "message",
        "stage",
      ]);
      expect(row.payload).toMatchObject({
        applicationId: applied.applicationId,
      });
    }
    const text = JSON.stringify(rows.map((row) => row.payload));
    for (const secret of [
      "Warung Contoh",
      "Jl. Uji",
      applied.did,
      applied.officerDid,
      applied.applicantRef,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("sends the restructure option to the officers and the borrower once, at day 31", async () => {
    const { applied } = await flow.activeLoan("col-restructure");
    await advanceToDpd(applied, 31);
    expect(await caseOf(applied)).toMatchObject({
      stage: "restructure_option",
    });
    expect(await inbox(applied.officerDid, "restructure_option")).toHaveLength(
      1,
    );
    expect(await inbox(applied.did, "restructure_option")).toHaveLength(1);
    expect(await inbox(applied.managerDid, "restructure_option")).toEqual([]);
    await nextDay();
    expect(await inbox(applied.did, "restructure_option")).toHaveLength(1);
  });

  it("puts the case back to current when the borrower pays up, with no notification", async () => {
    const { applied } = await flow.activeLoan("col-paid");
    await advanceToDpd(applied, 3);
    const loan = await flow.loanOf(applied);
    const twoWeeks = fromUnits(loan.weeklyInstallment * 2n);
    const paid = await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: twoWeeks },
    );
    expect(paid.status).toBe(202);
    await flow.drainAll();
    const notifications = (await flow.t.db.select().from(notificationsOutbox))
      .length;

    const result = await runDay();
    expect(result).toMatchObject({ casesUpdated: 1, notificationsWritten: 0 });
    expect(await caseOf(applied)).toMatchObject({
      stage: "current",
      daysPastDue: 0,
      stageEnteredOn: today(),
    });
    const all = await events(applied);
    expect(all.at(-1)).toMatchObject({
      fromStage: "reminder",
      toStage: "current",
      daysPastDue: 0,
      simDay: today(),
    });
    expect((await flow.t.db.select().from(notificationsOutbox)).length).toBe(
      notifications,
    );
  });

  it("closes the case of a loan that was paid off while it was late", async () => {
    const { applied } = await flow.activeLoan("col-repaid");
    await advanceToDpd(applied, 3);
    // The splits on their way count as paid: settle them first.
    await flow.drainAll();
    const loan = await flow.loanOf(applied);
    const paid = await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: fromUnits(loan.totalDue - loan.paid) },
    );
    expect(paid.status).toBe(202);
    await flow.drainAll();
    expect(await flow.dbStatus(applied)).toBe("repaid");
    expect(await caseOf(applied)).toMatchObject({ stage: "reminder" });

    expect(await runDay()).toMatchObject({ casesUpdated: 1, failed: [] });
    expect(await caseOf(applied)).toMatchObject({
      stage: "current",
      daysPastDue: 0,
    });
    // Nothing is left to track.
    expect(await runDay()).toMatchObject({ casesUpdated: 0 });
  });

  it("lets the app role move a case along and write its history, and nothing else", async () => {
    const { applied } = await flow.activeLoan("col-grants");
    await runDay();
    const row = await caseOf(applied);
    const [event] = await events(applied);
    await advanceToDpd(applied, 1);
    const [notice] = await inbox(applied.did);
    const denied = async (change: Promise<unknown>): Promise<void> => {
      await expect(change).rejects.toSatisfy((error: unknown) =>
        errorChain(error).includes("permission denied"),
      );
    };
    const db = flow.t.db;
    await denied(
      db
        .update(collectionCases)
        .set({ applicationId: row?.id ?? "" })
        .where(eq(collectionCases.id, row?.id ?? "")),
    );
    await denied(db.delete(collectionCases));
    await denied(
      db
        .update(collectionCaseEvents)
        .set({ toStage: "late" })
        .where(eq(collectionCaseEvents.id, event?.id ?? "")),
    );
    await denied(db.delete(collectionCaseEvents));
    await denied(
      db
        .update(notificationsOutbox)
        .set({ kind: "default_ready" })
        .where(eq(notificationsOutbox.id, notice?.id ?? "")),
    );
    await denied(db.delete(notificationsOutbox));
  });

  it("keeps tracking a defaulted loan, which the contract reports as 0 days past due", async () => {
    const { applied } = await flow.activeLoan("col-defaulted");
    // Past 90 days the loan is ready to be marked as defaulted.
    await flow.advanceDays(98);
    const first = await runDay();
    expect(first).toMatchObject({ casesUpdated: 1, failed: [] });
    expect(await caseOf(applied)).toMatchObject({
      stage: "default_ready",
      daysPastDue: 91,
    });
    expect(await inbox(applied.officerDid, "default_ready")).toHaveLength(1);
    expect(await inbox(applied.did, "default_ready")).toEqual([]);

    // The officer marks it: the chain's loan is Defaulted for real.
    await flow.recover(applied, "MarkDefault");
    expect(await flow.dbStatus(applied)).toBe("defaulted");
    expect(await flow.loanOf(applied)).toMatchObject({ status: DEFAULTED });

    // The contract counts no days for a Defaulted loan: it stays default_ready.
    const second = await nextDay();
    expect(second).toMatchObject({ casesUpdated: 0, notificationsWritten: 0 });
    expect(await caseOf(applied)).toMatchObject({
      stage: "default_ready",
      daysPastDue: 91,
    });
  });

  it("warns when a stage entry finds no officer to tell", async () => {
    const { applied } = await flow.activeLoan("col-no-officer");
    await flow.t.admin
      .update(koperasiMembers)
      .set({ status: "pending" })
      .where(eq(koperasiMembers.role, "koperasi_officer"));
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await advanceToDpd(applied, 8);

    expect(warn).toHaveBeenCalledWith("collections_no_officers", {
      koperasiId: applied.koperasiId,
    });
    // The case moved all the same; only the staff were not told.
    expect(await caseOf(applied)).toMatchObject({ stage: "field_visit" });
    expect(await inbox(applied.officerDid, "field_visit_task")).toHaveLength(0);
  });

  describe("GET /koperasi/:id/collections", () => {
    it("lists at most 200 cases, the longest past due first", async () => {
      const { applied } = await flow.activeLoan("col-cap");
      const [source] = await flow.t.db
        .select()
        .from(applications)
        .where(eq(applications.id, applied.applicationId));
      if (!source) throw new Error("no application");
      // 201 more loans of the koperasi, 1 to 201 days past due.
      const extra = await flow.t.admin
        .insert(applications)
        .values(
          Array.from({ length: 201 }, (_, index) => ({
            borrowerId: source.borrowerId,
            koperasiId: source.koperasiId,
            applicationRef: `col-cap-extra-${index}`,
            amount: source.amount,
            tenorWeeks: source.tenorWeeks,
            purpose: source.purpose,
            applicationDate: source.applicationDate,
            status: "defaulted",
          })),
        )
        .returning({ id: applications.id, ref: applications.applicationRef });
      await flow.t.admin.insert(collectionCases).values(
        extra.map((row) => ({
          applicationId: row.id,
          stage: "default_ready",
          daysPastDue: Number(row.ref.split("-").at(-1)) + 1,
          stageEnteredOn: today(),
        })),
      );

      const response = await flow.t.call(
        applied.officerDid,
        "GET",
        `/koperasi/${applied.koperasiId}/collections`,
      );
      expect(response.status).toBe(200);
      CollectionList.parse(await response.clone().json());
      const { cases } = await json<{ cases: { daysPastDue: number }[] }>(
        response,
      );
      expect(cases).toHaveLength(200);
      expect(cases.map((entry) => entry.daysPastDue)).toEqual(
        Array.from({ length: 200 }, (_, index) => 201 - index),
      );
    });

    it("lists the cases past due to the staff of the koperasi, and no one else", async () => {
      const { applied } = await flow.activeLoan("col-list");
      const other = await flow.provision("col-list-other");
      const path = `/koperasi/${applied.koperasiId}/collections`;

      // A case that is current is not listed.
      await runDay();
      const none = await flow.t.call(applied.officerDid, "GET", path);
      expect(none.status).toBe(200);
      expect(await json(none)).toEqual({ cases: [] });

      await advanceToDpd(applied, 8);
      for (const did of [
        applied.officerDid,
        applied.managerDid,
        applied.supervisorDid,
      ]) {
        const response = await flow.t.call(did, "GET", path);
        expect(response.status).toBe(200);
        expect(await json(response)).toEqual({
          cases: [
            {
              applicationId: applied.applicationId,
              stage: "field_visit",
              daysPastDue: 8,
              stageEnteredOn: today(),
            },
          ],
        });
      }
      for (const did of [applied.did, other.officerDid, null]) {
        const response = await flow.t.call(did, "GET", path);
        expect(response.status).toBe(did === null ? 401 : 404);
      }
      expect(
        (
          await flow.t.call(
            applied.officerDid,
            "GET",
            "/koperasi/nope/collections",
          )
        ).status,
      ).toBe(404);
    });
  });

  describe("notifications", () => {
    it("lists a user's own notifications, newest first, with an unread filter", async () => {
      const { applied } = await flow.activeLoan("col-inbox");
      await advanceToDpd(applied, 4);

      const response = await flow.t.call(
        applied.did,
        "GET",
        "/me/notifications",
      );
      expect(response.status).toBe(200);
      NotificationList.parse(await response.clone().json());
      const { notifications } = await json<{
        notifications: NotificationBody[];
      }>(response);
      expect(notifications.map((n) => n.payload.daysPastDue)).toEqual([
        4, 3, 2, 1, 0,
      ]);
      // The last of them is the reminder of the day before the installment fell due.
      expect(notifications.at(-1)?.kind).toBe("reminder_due_tomorrow");
      expect(notifications[0]).toMatchObject({
        applicationId: applied.applicationId,
        kind: "reminder_overdue",
        readAt: null,
      });
      expect(Object.keys(notifications[0] ?? {}).sort()).toEqual([
        "applicationId",
        "createdAt",
        "id",
        "kind",
        "payload",
        "readAt",
        "simDay",
      ]);

      const [first] = notifications;
      const read = await flow.t.call(
        applied.did,
        "POST",
        `/me/notifications/${first?.id}/read`,
      );
      expect(read.status).toBe(200);
      const unread = await json<{ notifications: NotificationBody[] }>(
        await flow.t.call(applied.did, "GET", "/me/notifications?unread=true"),
      );
      expect(unread.notifications.map((n) => n.id)).not.toContain(first?.id);
      expect(unread.notifications).toHaveLength(4);
      // `true` is the one value the filter takes.
      for (const value of ["maybe", "false", "", "TRUE", "1"]) {
        const refused = await flow.t.call(
          applied.did,
          "GET",
          `/me/notifications?unread=${value}`,
        );
        expect(refused.status, `unread=${value}`).toBe(400);
        expect(await json(refused)).toEqual({ error: "INVALID_REQUEST" });
      }
    });

    it("lists the latest simulated day first, and the newest within a day first", async () => {
      const { applied } = await flow.activeLoan("col-order");
      const recipient = await flow.t.userId(applied.did);
      const now = Date.now();
      const row = (kind: string, simDay: string, ageMs: number) => ({
        recipientUserId: recipient,
        applicationId: applied.applicationId,
        kind,
        simDay,
        payload: {
          applicationId: applied.applicationId,
          stage: "reminder",
          daysPastDue: 1,
          message: "Pengingat cicilan.",
        },
        createdAt: new Date(now - ageMs),
      });
      // Written in an order that is not the order of the days.
      const inserted = await flow.t.admin
        .insert(notificationsOutbox)
        .values([
          row("reminder_overdue", "2030-01-02", 3_600_000),
          row("reminder_due_tomorrow", "2030-01-01", 0),
          row("field_visit_task", "2030-01-02", 1_800_000),
        ])
        .returning({
          id: notificationsOutbox.id,
          kind: notificationsOutbox.kind,
        });
      const idOf = (kind: string): string | undefined =>
        inserted.find((entry) => entry.kind === kind)?.id;

      const { notifications } = await json<{
        notifications: NotificationBody[];
      }>(await flow.t.call(applied.did, "GET", "/me/notifications"));
      expect(notifications.map((n) => n.id)).toEqual([
        idOf("field_visit_task"),
        idOf("reminder_overdue"),
        idOf("reminder_due_tomorrow"),
      ]);
    });

    it("marks a notification read once and answers the same again", async () => {
      const { applied } = await flow.activeLoan("col-read");
      await advanceToDpd(applied, 1);
      const [row] = await inbox(applied.did);
      const path = `/me/notifications/${row?.id}/read`;

      const first = await json<NotificationBody>(
        await flow.t.call(applied.did, "POST", path),
      );
      expect(first.readAt).not.toBeNull();
      await nextDay();
      const again = await flow.t.call(applied.did, "POST", path);
      expect(again.status).toBe(200);
      expect(await json<NotificationBody>(again)).toEqual(first);
    });

    it("hides another user's notification: 404 to read, and it stays unread", async () => {
      const { applied } = await flow.activeLoan("col-hidden");
      await advanceToDpd(applied, 8);
      const [mine] = await inbox(applied.did);
      const [task] = await inbox(applied.officerDid, "field_visit_task");

      // The officer cannot touch the borrower's, nor the borrower the officer's.
      for (const [did, id] of [
        [applied.officerDid, mine?.id],
        [applied.did, task?.id],
        [applied.managerDid, mine?.id],
      ] as const) {
        const response = await flow.t.call(
          did,
          "POST",
          `/me/notifications/${id}/read`,
        );
        expect(response.status).toBe(404);
      }
      expect(
        (await flow.t.call(applied.did, "POST", "/me/notifications/nope/read"))
          .status,
      ).toBe(404);
      const rows = await flow.t.db.select().from(notificationsOutbox);
      expect(rows.every((row) => row.readAt === null)).toBe(true);

      // Nor is it in their list.
      const theirs = await json<{ notifications: NotificationBody[] }>(
        await flow.t.call(applied.officerDid, "GET", "/me/notifications"),
      );
      expect(theirs.notifications.map((n) => n.id)).toEqual(
        expect.not.arrayContaining([mine?.id]),
      );
      expect((await flow.t.call(null, "GET", "/me/notifications")).status).toBe(
        401,
      );
    });
  });
});
