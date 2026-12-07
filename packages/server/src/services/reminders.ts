import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { directInstallments, lateReminders, telegramLinks } from "../db/schema";
import { sendTelegramMessage } from "../integrations/telegram";
import { lateLoans } from "./direct-loans";

/** PRD §7.2 level 1: a reminder every day from the first to the seventh day late. */
export const REMINDER_DAYS = 7;
const CODE_TTL_MS = 15 * 60_000;

const rupiah = (amount: number) =>
  `Rp${amount.toLocaleString("id-ID", { maximumFractionDigits: 0 })}`;

export const lateMessage = (input: {
  businessName: string;
  dayLate: number;
  owed: number;
  lateFee: number;
  payUrl: string | null;
}) =>
  [
    `Halo, pinjaman usaha ${input.businessName} sudah telat ${input.dayLate} hari.`,
    `Yang harus dibayar: ${rupiah(input.owed)}${
      input.lateFee > 0
        ? ` (sudah termasuk denda ${rupiah(input.lateFee)})`
        : ""
    }.`,
    "Denda bertambah setiap hari. Segera bayar supaya tidak makin besar.",
    ...(input.payUrl ? [`Bayar di ${input.payUrl}`] : []),
  ].join("\n");

/** A new link code for the user; the old code, and a chat already linked, are replaced. */
export async function startTelegramLink(
  db: Db,
  config: ApiConfig,
  userId: string,
  nowMs: number,
): Promise<{ url: string; expiresAt: string }> {
  const telegram = config.integrations.telegram;
  if (!telegram) throw new Error("telegram is not configured");
  const code = randomBytes(12).toString("base64url");
  const expiresAt = new Date(nowMs + CODE_TTL_MS);
  await db
    .insert(telegramLinks)
    .values({ userId, code, codeExpiresAt: expiresAt })
    .onConflictDoUpdate({
      target: telegramLinks.userId,
      set: { code, codeExpiresAt: expiresAt },
    });
  return {
    url: `https://t.me/${telegram.botUsername}?start=${code}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function telegramStatus(db: Db, userId: string) {
  const [row] = await db
    .select({ chatId: telegramLinks.chatId })
    .from(telegramLinks)
    .where(eq(telegramLinks.userId, userId));
  return { linked: Boolean(row?.chatId) };
}

export async function unlinkTelegram(db: Db, userId: string): Promise<void> {
  await db
    .update(telegramLinks)
    .set({ chatId: null, linkedAt: null })
    .where(eq(telegramLinks.userId, userId));
}

/**
 * The bot received `/start <code>`: attach the chat to the user who made the
 * code. Returns the reply to send, never an error, so a wrong code teaches
 * nothing about which codes exist.
 */
export async function handleTelegramStart(
  db: Db,
  input: { chatId: string; text: string },
  nowMs: number,
): Promise<string> {
  const code = /^\/start(?:@\w+)?\s+(\S+)$/.exec(input.text.trim())?.[1];
  if (!code) {
    return "Halo! Untuk menerima pengingat, buka Lokartha lalu tekan tombol Hubungkan Telegram.";
  }
  const [row] = await db
    .select()
    .from(telegramLinks)
    .where(eq(telegramLinks.code, code));
  if (!row || row.codeExpiresAt.getTime() < nowMs) {
    return "Kode ini sudah tidak berlaku. Buka Lokartha dan tekan Hubungkan Telegram lagi.";
  }
  // One chat belongs to one user: the newest link wins.
  await db
    .update(telegramLinks)
    .set({ chatId: null, linkedAt: null })
    .where(eq(telegramLinks.chatId, input.chatId));
  await db
    .update(telegramLinks)
    // The code works once.
    .set({
      chatId: input.chatId,
      linkedAt: new Date(nowMs),
      code: randomBytes(12).toString("base64url"),
      codeExpiresAt: new Date(nowMs),
    })
    .where(and(eq(telegramLinks.userId, row.userId)));
  return "Terhubung. Kamu akan dapat pengingat di sini kalau ada cicilan yang telat.";
}

export interface ReminderResult {
  sent: number;
  /** Late loans whose borrower has not linked Telegram. */
  noChat: number;
  failed: number;
}

/**
 * Sends today's reminders. Safe to run many times a day: each installment gets
 * one reminder per day late (`late_reminders`), recorded after the send, so a
 * failed send is tried again on the next run.
 */
export async function sendLateReminders(
  db: Db,
  config: ApiConfig,
  nowMs: number,
  send: typeof sendTelegramMessage = sendTelegramMessage,
): Promise<ReminderResult> {
  const result: ReminderResult = { sent: 0, noChat: 0, failed: 0 };
  const telegram = config.integrations.telegram;
  if (!telegram) return result;
  const late = (await lateLoans(db, nowMs)).filter(
    (row) => row.daysLate >= 1 && row.daysLate <= REMINDER_DAYS,
  );
  if (late.length === 0) return result;

  const links = await db
    .select()
    .from(telegramLinks)
    .where(
      inArray(
        telegramLinks.userId,
        late.map((row) => row.borrowerUserId),
      ),
    );
  const chatOf = new Map(links.map((row) => [row.userId, row.chatId]));
  const installments = await db
    .select({ id: directInstallments.id, loanId: directInstallments.loanId })
    .from(directInstallments)
    .where(
      inArray(
        directInstallments.id,
        late.map((row) => row.installmentId),
      ),
    );
  const sent = await db
    .select()
    .from(lateReminders)
    .where(
      inArray(
        lateReminders.installmentId,
        installments.map((row) => row.id),
      ),
    );

  for (const row of late) {
    const chatId = chatOf.get(row.borrowerUserId);
    if (!chatId) {
      result.noChat += 1;
      continue;
    }
    if (
      sent.some(
        (s) =>
          s.installmentId === row.installmentId && s.dayLate === row.daysLate,
      )
    ) {
      continue;
    }
    try {
      await send(
        telegram.botToken,
        chatId,
        lateMessage({
          businessName: row.businessName,
          dayLate: row.daysLate,
          owed: row.outstanding + row.lateFee,
          lateFee: row.lateFee,
          payUrl: config.integrations.publicAppUrl
            ? `${config.integrations.publicAppUrl}/beranda`
            : null,
        }),
      );
    } catch {
      result.failed += 1;
      continue;
    }
    await db
      .insert(lateReminders)
      .values({ installmentId: row.installmentId, dayLate: row.daysLate })
      .onConflictDoNothing();
    result.sent += 1;
  }
  return result;
}
