import {
  NOTIFICATION_PAGE,
  NotificationList,
  NotificationView,
  UnreadQuery,
  Uuid,
} from "@lokartha/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import { notificationsOutbox } from "../db/schema";
import { InvalidRequest, NotFound } from "../errors";
import { limitBody, rateLimit } from "../http";
import { logger } from "../logger";
import { audit } from "../services/audit";

const MAX_PER_MINUTE = 60;
const ONE_MINUTE_MS = 60_000;

const columns = {
  id: notificationsOutbox.id,
  applicationId: notificationsOutbox.applicationId,
  koperasiId: notificationsOutbox.koperasiId,
  subjectId: notificationsOutbox.subjectId,
  kind: notificationsOutbox.kind,
  simDay: notificationsOutbox.simDay,
  payload: notificationsOutbox.payload,
  createdAt: notificationsOutbox.createdAt,
  readAt: notificationsOutbox.readAt,
};

type NotificationRow = {
  id: string;
  applicationId: string | null;
  koperasiId: string | null;
  subjectId: string | null;
  kind: string;
  simDay: string;
  payload: unknown;
  createdAt: Date;
  readAt: Date | null;
};

/**
 * A notification as the API shows it: the loan, koperasi and subject ids only
 * when it has them, since a loan notice is not about a koperasi's subject and
 * a pool notice is not about a loan.
 */
function present(row: NotificationRow): NotificationView {
  const { applicationId, koperasiId, subjectId, createdAt, readAt, ...rest } =
    row;
  return NotificationView.parse({
    ...rest,
    ...(applicationId === null ? {} : { applicationId }),
    ...(koperasiId === null ? {} : { koperasiId }),
    ...(subjectId === null ? {} : { subjectId }),
    createdAt: createdAt.toISOString(),
    readAt: readAt === null ? null : readAt.toISOString(),
  });
}

/**
 * A user's own notifications: the 100 of the latest simulated days (the
 * newest first within a day), optionally only the unread ones (`?unread=true`),
 * and marking one read. Someone else's notification is a 404, like a missing
 * one.
 */
export function notificationRoutes(deps: { clock: Clock }): Hono<AppEnv> {
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock: deps.clock,
  });

  return new Hono<AppEnv>()
    .get("/me/notifications", limitBody(), limiter, async (c) => {
      const unread = UnreadQuery.safeParse(c.req.query("unread"));
      if (!unread.success) throw new InvalidRequest();
      const notifications = await c.var.db
        .select(columns)
        .from(notificationsOutbox)
        .where(
          and(
            eq(notificationsOutbox.recipientUserId, c.var.user.id),
            unread.data === undefined
              ? undefined
              : isNull(notificationsOutbox.readAt),
          ),
        )
        .orderBy(
          desc(notificationsOutbox.simDay),
          desc(notificationsOutbox.createdAt),
          desc(notificationsOutbox.id),
        )
        .limit(NOTIFICATION_PAGE);
      // One row at a time: a row that does not parse is skipped and logged
      // (ids and kind only), and does not take the whole list down with it.
      const shown: NotificationView[] = [];
      for (const row of notifications) {
        try {
          shown.push(present(row));
        } catch {
          logger.warn("notification_unreadable", {
            notificationId: row.id,
            kind: row.kind,
          });
        }
      }
      return c.json(NotificationList.parse({ notifications: shown }));
    })
    .post("/me/notifications/:id/read", limitBody(), limiter, async (c) => {
      const id = c.req.param("id");
      if (!Uuid.safeParse(id).success) throw new NotFound();
      const { db, user } = c.var;
      const row = await db.transaction(async (tx) => {
        const owned = and(
          eq(notificationsOutbox.id, id),
          eq(notificationsOutbox.recipientUserId, user.id),
        );
        const [found] = await tx
          .select(columns)
          .from(notificationsOutbox)
          .where(owned)
          .for("update");
        if (!found) throw new NotFound();
        if (found.readAt) return found;
        const [read] = await tx
          .update(notificationsOutbox)
          .set({ readAt: new Date(deps.clock.nowMs()) })
          .where(owned)
          .returning(columns);
        if (!read) throw new Error("notification read returned no row");
        await audit(tx, {
          actorUserId: user.id,
          action: "notification.read",
          objectType: "notification",
          objectId: id,
        });
        return read;
      });
      return c.json(present(row));
    });
}
