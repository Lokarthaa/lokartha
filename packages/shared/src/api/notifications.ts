import { z } from "zod";
import { Uuid } from "./common";
import { COLLECTION_STAGES } from "./loans";

/** What a loan notification tells its borrower or officer. */
export const NOTIFICATION_KINDS = [
  "reminder_due_tomorrow",
  "reminder_overdue",
  "field_visit_task",
  "restructure_option",
  "default_ready",
] as const;

/** What a pool notification tells the signers of a koperasi. */
export const POOL_NOTIFICATION_KINDS = [
  "withdrawal_requested",
  "withdrawal_paid",
  "withdrawal_blocked",
  "withdrawal_cancelled",
  "change_proposed",
  "change_executed",
  "change_cancelled",
  "change_superseded",
  "recovery_proposed",
  "recovery_executed",
  "recovery_cancelled",
  "pool_paused",
  "pool_unpaused",
  "reconciliation_alarm",
] as const;

/** Every kind a notification can have, loan and pool. */
export const ALL_NOTIFICATION_KINDS = [
  ...NOTIFICATION_KINDS,
  ...POOL_NOTIFICATION_KINDS,
] as const;

/** The payload of a loan notice: ids, the stage, and a plain message. */
export const LoanNoticePayload = z.object({
  applicationId: Uuid,
  daysPastDue: z.number().int().nonnegative(),
  stage: z.enum(COLLECTION_STAGES),
  message: z.string(),
});
export type LoanNoticePayload = z.infer<typeof LoanNoticePayload>;

/** The payload of a pool notice: ids, the kind, a plain message and, when there is one, the time and the amount. No personal data. */
export const PoolNoticePayload = z.object({
  koperasiId: Uuid,
  subjectId: Uuid,
  kind: z.enum(POOL_NOTIFICATION_KINDS),
  /** ISO 8601: when the pool lets the subject run. */
  executableAt: z.iso.datetime().optional(),
  /** Rupiah. */
  amount: z.number().int().nonnegative().optional(),
  message: z.string(),
});
export type PoolNoticePayload = z.infer<typeof PoolNoticePayload>;

/**
 * A notification as its recipient reads it. A loan notice has an
 * `applicationId`; a pool notice has a `koperasiId` and a `subjectId` (the
 * withdrawal, change, recovery or pause it is about). Each id is present only
 * when it applies.
 */
export const NotificationView = z.object({
  id: Uuid,
  applicationId: Uuid.optional(),
  koperasiId: Uuid.optional(),
  subjectId: Uuid.optional(),
  kind: z.enum(ALL_NOTIFICATION_KINDS),
  /** The simulated day (UTC date) the notice was written on. */
  simDay: z.iso.date(),
  payload: z.union([LoanNoticePayload, PoolNoticePayload]),
  createdAt: z.iso.datetime(),
  /** Null until the recipient has read it. */
  readAt: z.iso.datetime().nullable(),
});
export type NotificationView = z.infer<typeof NotificationView>;

/** The most notifications a list answers with. */
export const NOTIFICATION_PAGE = 100;

/** What `GET /me/notifications` returns. */
export const NotificationList = z.object({
  notifications: z.array(NotificationView).max(NOTIFICATION_PAGE),
});
export type NotificationList = z.infer<typeof NotificationList>;

/** `?unread=true` is the only filter there is: nothing else is a value of it. */
export const UnreadQuery = z.literal("true").optional();
