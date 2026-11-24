import { and, eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { notificationsOutbox } from "../db/schema";
import {
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";
import { errorChain } from "../test/db";
import { notifyPoolSigners, POOL_MESSAGES } from "./notifier";

interface NotificationBody {
  id: string;
  applicationId?: string;
  koperasiId?: string;
  subjectId?: string;
  kind: string;
  simDay: string;
  payload: Record<string, unknown>;
  readAt: string | null;
}

describe("pool notices", () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await testApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.reset();
  });

  const notify = (
    koperasiId: string,
    subjectId: string,
    kind: "withdrawal_requested" | "pool_paused" = "withdrawal_requested",
    payload: { executableAt?: string; amount?: number } = {},
  ): Promise<number> =>
    t.db.transaction((tx) =>
      notifyPoolSigners(tx, {
        koperasiId,
        kind,
        subjectId,
        simDay: "2026-11-01",
        payload,
      }),
    );

  it("tells every active officer, manager and supervisor, and no one else", async () => {
    const seeded = await seedKoperasi(t, "notice-all", 1);
    await seedBorrowerMember(
      t,
      seeded.koperasiId,
      seeded.managerDid,
      "did:privy:notice-all-borrower",
    );
    const subjectId = crypto.randomUUID();
    expect(await notify(seeded.koperasiId, subjectId)).toBe(4);
    const rows = await t.db.select().from(notificationsOutbox);
    expect(rows).toHaveLength(4);
    const recipients = new Set(rows.map((row) => row.recipientUserId));
    for (const did of [
      seeded.officerDid,
      seeded.managerDid,
      seeded.supervisorDid,
      ...seeded.extraOfficerDids,
    ]) {
      expect(recipients.has(await t.userId(did))).toBe(true);
    }
    expect(
      recipients.has(await t.userId("did:privy:notice-all-borrower")),
    ).toBe(false);
  });

  it("writes a pool notice once per recipient, kind and subject", async () => {
    const seeded = await seedKoperasi(t, "notice-dedupe");
    const subjectId = crypto.randomUUID();
    expect(await notify(seeded.koperasiId, subjectId)).toBe(3);
    expect(await notify(seeded.koperasiId, subjectId)).toBe(0);
    // Another kind of the same subject, or another subject, is news.
    expect(await notify(seeded.koperasiId, subjectId, "pool_paused")).toBe(3);
    expect(await notify(seeded.koperasiId, crypto.randomUUID())).toBe(3);
    expect(await t.db.select().from(notificationsOutbox)).toHaveLength(9);
  });

  it("carries only ids, the kind, a plain message and the optional time and amount", async () => {
    const seeded = await seedKoperasi(t, "notice-payload");
    const subjectId = crypto.randomUUID();
    await notify(seeded.koperasiId, subjectId);
    await notify(seeded.koperasiId, crypto.randomUUID(), "pool_paused", {
      executableAt: "2026-11-04T00:00:00.000Z",
      amount: 5_000_000,
    });
    const rows = await t.db.select().from(notificationsOutbox);
    const plain = rows.find((row) => row.subjectId === subjectId);
    expect(plain?.payload).toEqual({
      koperasiId: seeded.koperasiId,
      subjectId,
      kind: "withdrawal_requested",
      message: POOL_MESSAGES.withdrawal_requested,
    });
    const timed = rows.find((row) => row.kind === "pool_paused");
    expect(Object.keys(timed?.payload ?? {}).sort()).toEqual([
      "amount",
      "executableAt",
      "kind",
      "koperasiId",
      "message",
      "subjectId",
    ]);
    expect(timed?.payload).toMatchObject({
      executableAt: "2026-11-04T00:00:00.000Z",
      amount: 5_000_000,
    });
    for (const row of rows) {
      const text = JSON.stringify(row.payload);
      expect(text).not.toMatch(/did:privy|@|wallet|0x[0-9a-f]{40}/i);
      expect(row.applicationId).toBeNull();
      expect(row.koperasiId).toBe(seeded.koperasiId);
    }
    for (const message of Object.values(POOL_MESSAGES)) {
      expect(message).not.toMatch(/wallet|token|gas|blockchain|nonce/i);
    }
  });

  it("writes nothing for a koperasi with no one to tell", async () => {
    expect(await notify(crypto.randomUUID(), crypto.randomUUID())).toBe(0);
  });

  it("keeps a notice of the same kind for each event of a koperasi", async () => {
    const seeded = await seedKoperasi(t, "notice-events");
    // Two pauses of one koperasi: each has its own event id, so each is news.
    expect(
      await notify(seeded.koperasiId, crypto.randomUUID(), "pool_paused"),
    ).toBe(3);
    expect(
      await notify(seeded.koperasiId, crypto.randomUUID(), "pool_paused"),
    ).toBe(3);
    expect(await t.db.select().from(notificationsOutbox)).toHaveLength(6);
  });

  it("keeps a loan notice about a loan only and a pool notice about a koperasi's subject only", async () => {
    const seeded = await seedKoperasi(t, "notice-check");
    const recipientUserId = await t.userId(seeded.officerDid);
    const refused = async (
      row: Partial<typeof notificationsOutbox.$inferInsert> & { kind: string },
    ): Promise<void> => {
      await expect(
        t.admin.insert(notificationsOutbox).values({
          recipientUserId,
          simDay: "2026-11-01",
          payload: {},
          ...row,
        }),
      ).rejects.toSatisfy((error: unknown) =>
        errorChain(error).includes("notifications_outbox_subject_check"),
      );
    };
    const other = crypto.randomUUID();
    // Neither a loan nor a koperasi.
    await refused({ kind: "pool_paused" });
    await refused({ kind: "reminder_overdue" });
    // A loan notice that is also about a koperasi's subject.
    await refused({
      kind: "reminder_overdue",
      applicationId: other,
      koperasiId: seeded.koperasiId,
    });
    await refused({
      kind: "reminder_overdue",
      applicationId: other,
      subjectId: other,
    });
    // A pool notice that is about a loan, or has no subject.
    await refused({
      kind: "pool_paused",
      koperasiId: seeded.koperasiId,
      subjectId: other,
      applicationId: other,
    });
    await refused({ kind: "pool_paused", koperasiId: seeded.koperasiId });
    await refused({ kind: "pool_paused", subjectId: other });
    await t.admin.insert(notificationsOutbox).values({
      recipientUserId,
      simDay: "2026-11-01",
      payload: {},
      kind: "pool_paused",
      koperasiId: seeded.koperasiId,
      subjectId: other,
    });
  });

  it("lists the notices that parse and skips, with a log, one that does not", async () => {
    const seeded = await seedKoperasi(t, "notice-malformed");
    const subjectId = crypto.randomUUID();
    await notify(seeded.koperasiId, subjectId);
    const brokenId = crypto.randomUUID();
    await t.admin.insert(notificationsOutbox).values({
      id: brokenId,
      recipientUserId: await t.userId(seeded.officerDid),
      koperasiId: seeded.koperasiId,
      subjectId: crypto.randomUUID(),
      kind: "pool_paused",
      simDay: "2026-11-01",
      payload: { unexpected: "shape" },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await t.call(
      seeded.officerDid,
      "GET",
      "/me/notifications",
    );
    expect(response.status).toBe(200);
    const { notifications } = (await response.json()) as {
      notifications: NotificationBody[];
    };
    expect(notifications.map((notice) => notice.subjectId)).toEqual([
      subjectId,
    ]);
    const lines = log.mock.calls.map((call) => String(call[0]));
    log.mockRestore();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      event: "notification_unreadable",
      notificationId: brokenId,
      kind: "pool_paused",
    });
    expect(lines[0]).not.toContain("unexpected");
  });

  it("lists pool notices with their koperasi and subject, and loan ones as before", async () => {
    const seeded = await seedKoperasi(t, "notice-route");
    const subjectId = crypto.randomUUID();
    await notify(seeded.koperasiId, subjectId);
    const response = await t.call(
      seeded.officerDid,
      "GET",
      "/me/notifications",
    );
    expect(response.status).toBe(200);
    const { notifications } = (await response.json()) as {
      notifications: NotificationBody[];
    };
    expect(notifications).toHaveLength(1);
    const [notice] = notifications;
    expect(notice).toMatchObject({
      koperasiId: seeded.koperasiId,
      subjectId,
      kind: "withdrawal_requested",
      simDay: "2026-11-01",
      readAt: null,
    });
    expect(Object.keys(notice ?? {}).sort()).toEqual([
      "createdAt",
      "id",
      "kind",
      "koperasiId",
      "payload",
      "readAt",
      "simDay",
      "subjectId",
    ]);

    const read = await t.call(
      seeded.officerDid,
      "POST",
      `/me/notifications/${notice?.id}/read`,
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as NotificationBody;
    expect(body.koperasiId).toBe(seeded.koperasiId);
    expect(body.readAt).not.toBeNull();
    const [row] = await t.db
      .select()
      .from(notificationsOutbox)
      .where(
        and(
          eq(notificationsOutbox.id, notice?.id ?? ""),
          eq(notificationsOutbox.subjectId, subjectId),
        ),
      );
    expect(row?.readAt).not.toBeNull();
  });
});
