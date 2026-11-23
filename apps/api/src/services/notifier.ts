import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  type COLLECTION_STAGES,
  koperasiMembers,
  type NOTIFICATION_KINDS,
  notificationsOutbox,
} from "../db/schema";

export type CollectionStage = (typeof COLLECTION_STAGES)[number];
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/** Who reads the message: the borrower of the loan, or an officer of its koperasi. */
export type Audience = "borrower" | "officer";

export interface Recipient {
  userId: string;
  audience: Audience;
}

export interface Notice {
  applicationId: string;
  kind: NotificationKind;
  /** The simulated day, `YYYY-MM-DD`. */
  simDay: string;
  daysPastDue: number;
  stage: CollectionStage;
}

/**
 * The short message of a notification, in plain Indonesian. It names no one and
 * no amount: only how late the installment is.
 */
export function messageFor(
  kind: NotificationKind,
  daysPastDue: number,
  audience: Audience,
): string {
  const late = `Cicilan terlambat ${daysPastDue} hari.`;
  switch (kind) {
    case "reminder_due_tomorrow":
      return "Cicilan jatuh tempo besok. Mohon siapkan pembayarannya.";
    case "reminder_overdue":
      return `${late} Mohon segera dibayar.`;
    case "field_visit_task":
      return `${late} Mohon jadwalkan kunjungan ke warung.`;
    case "restructure_option":
      return audience === "borrower"
        ? `${late} Hubungi koperasi untuk membahas keringanan cicilan.`
        : `${late} Mohon tawarkan keringanan cicilan.`;
    case "default_ready":
      return `${late} Pinjaman siap ditetapkan gagal bayar.`;
  }
}

/** The active officers of a koperasi. */
export async function officersOf(
  tx: Db,
  koperasiId: string,
): Promise<Recipient[]> {
  const rows = await tx
    .select({ userId: koperasiMembers.userId })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.role, "koperasi_officer"),
        eq(koperasiMembers.status, "active"),
      ),
    );
  return rows.map((row) => ({ userId: row.userId, audience: "officer" }));
}

/**
 * Writes `notice` to each recipient's outbox, and returns how many were
 * written. A recipient already told of this kind of this loan on this day is
 * skipped, so writing a notice again changes nothing.
 */
export async function notify(
  tx: Db,
  recipients: readonly Recipient[],
  notice: Notice,
): Promise<number> {
  if (recipients.length === 0) return 0;
  const written = await tx
    .insert(notificationsOutbox)
    .values(
      recipients.map((recipient) => ({
        recipientUserId: recipient.userId,
        applicationId: notice.applicationId,
        kind: notice.kind,
        simDay: notice.simDay,
        payload: {
          applicationId: notice.applicationId,
          daysPastDue: notice.daysPastDue,
          stage: notice.stage,
          message: messageFor(
            notice.kind,
            notice.daysPastDue,
            recipient.audience,
          ),
        },
      })),
    )
    .onConflictDoNothing()
    .returning({ id: notificationsOutbox.id });
  return written.length;
}
