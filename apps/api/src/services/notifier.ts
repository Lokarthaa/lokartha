import { and, eq, inArray } from "drizzle-orm";
import { STAFF_ROLES } from "../auth/guards";
import type { Db } from "../db/client";
import {
  type COLLECTION_STAGES,
  koperasiMembers,
  type NOTIFICATION_KINDS,
  notificationsOutbox,
  type POOL_NOTIFICATION_KINDS,
} from "../db/schema";

export type CollectionStage = (typeof COLLECTION_STAGES)[number];
/** The kinds of a loan notice, for a borrower or an officer. */
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/** The kinds of a pool notice, for the signers of a koperasi. */
export type PoolNotificationKind = (typeof POOL_NOTIFICATION_KINDS)[number];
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

/**
 * What each pool notice says, in plain Indonesian. It names no one and no
 * amount: the payload carries the amount when there is one.
 */
export const POOL_MESSAGES: Record<PoolNotificationKind, string> = {
  withdrawal_requested:
    "Penarikan kas koperasi sudah diajukan dan menunggu masa tunda sebelum bisa dijalankan.",
  withdrawal_paid:
    "Penarikan kas koperasi sudah dibayarkan ke rekening koperasi.",
  withdrawal_blocked:
    "Penarikan kas tertahan dan tidak bisa dijalankan. Batalkan lalu ajukan lagi.",
  withdrawal_cancelled: "Penarikan kas koperasi dibatalkan.",
  change_proposed:
    "Perubahan pengaturan koperasi diajukan dan menunggu masa tunda sebelum bisa dijalankan.",
  change_executed: "Perubahan pengaturan koperasi sudah dijalankan.",
  change_cancelled: "Perubahan pengaturan koperasi dibatalkan.",
  change_superseded:
    "Perubahan pengaturan koperasi tidak berlaku lagi karena daftar penanda tangan diganti.",
  recovery_proposed:
    "Pemulihan darurat daftar penanda tangan diajukan dan menunggu masa tunda sebelum bisa dijalankan. Pengurus atau pengawas dapat membatalkannya.",
  recovery_executed:
    "Pemulihan darurat dijalankan. Daftar penanda tangan koperasi sudah diganti.",
  recovery_cancelled: "Pemulihan darurat dibatalkan.",
  pool_paused:
    "Pool koperasi dijeda. Pengajuan, persetujuan, pencairan, dan penarikan baru ditahan; pembayaran tetap berjalan.",
  pool_unpaused: "Jeda pool koperasi dicabut. Layanan berjalan seperti biasa.",
  reconciliation_alarm:
    "Pencocokan harian menemukan selisih pada pool koperasi. Tim Lokartha sedang memeriksa.",
};

/** The active officers, managers and supervisors of a koperasi: everyone who signs for it. */
export async function signersOf(tx: Db, koperasiId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ userId: koperasiMembers.userId })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.role, [...STAFF_ROLES]),
      ),
    );
  return rows.map((row) => row.userId);
}

export interface PoolNotice {
  koperasiId: string;
  kind: PoolNotificationKind;
  /**
   * The id of the event the notice is about: the withdrawal, change or recovery
   * row, or the row of its own pause or unpause event. Each event has its own
   * id: a notice is written once per recipient, kind and subject, so a reused
   * id would hide the next event of that kind.
   */
  subjectId: string;
  /** The simulated day, `YYYY-MM-DD`. */
  simDay: string;
  /** Who is told, when not every current signer: the users, as ids. */
  recipients?: readonly string[];
  /** What the notice says, when it is not the kind's own message. Plain Indonesian, no names. */
  message?: string;
  payload: {
    /** When the pool lets it run, as an ISO time. */
    executableAt?: string;
    /** Rupiah. */
    amount?: number;
  };
}

/**
 * Writes a pool notice to every active officer, manager and supervisor of the
 * koperasi, and returns how many were written. A recipient already told of
 * this kind of this subject is skipped, so writing a notice again changes
 * nothing. The payload holds ids, the kind, a plain message and, when given,
 * the time and the amount: no names or other personal data.
 */
export async function notifyPoolSigners(
  tx: Db,
  notice: PoolNotice,
): Promise<number> {
  const recipients =
    notice.recipients ?? (await signersOf(tx, notice.koperasiId));
  if (recipients.length === 0) return 0;
  const { executableAt, amount } = notice.payload;
  const payload = {
    koperasiId: notice.koperasiId,
    subjectId: notice.subjectId,
    kind: notice.kind,
    ...(executableAt === undefined ? {} : { executableAt }),
    ...(amount === undefined ? {} : { amount }),
    message: notice.message ?? POOL_MESSAGES[notice.kind],
  };
  const written = await tx
    .insert(notificationsOutbox)
    .values(
      recipients.map((recipientUserId) => ({
        recipientUserId,
        koperasiId: notice.koperasiId,
        subjectId: notice.subjectId,
        kind: notice.kind,
        simDay: notice.simDay,
        payload,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: notificationsOutbox.id });
  return written.length;
}
