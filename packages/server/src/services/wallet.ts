import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  type WALLET_ENTRY_KINDS,
  walletEntries,
  walletTransfers,
} from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import {
  createPayout,
  createQrisPayment,
  PAYOUT_BANKS,
  type PayoutBank,
  simulatePayment,
  XenditError,
} from "../integrations/xendit";

/** Top-ups are whole Rupiah inside this range. */
export const MIN_TOPUP = 10_000;
export const MAX_TOPUP = 25_000_000;

export type WalletEntryKind = (typeof WALLET_ENTRY_KINDS)[number];

export interface WalletView {
  balance: number;
  topupAvailable: boolean;
  entries: Array<{
    id: string;
    kind: string;
    amount: number;
    createdAt: string;
  }>;
  transfers: Array<{
    id: string;
    kind: string;
    status: string;
    amount: number;
    qrString: string | null;
    bank: string | null;
    accountHolder: string | null;
    accountLast4: string | null;
    failureCode: string | null;
    createdAt: string;
  }>;
}

/** Serializes every balance change of one wallet. */
export async function lockWallet(db: Db, userId: string): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`wallet:${userId}`}))`,
  );
}

/** Sum of the ledger: the only place a balance comes from. */
export async function walletBalance(db: Db, userId: string): Promise<number> {
  const rows = await db
    .select({ amount: walletEntries.amount })
    .from(walletEntries)
    .where(eq(walletEntries.userId, userId));
  return rows.reduce((sum, row) => sum + row.amount, 0);
}

export async function credit(
  db: Db,
  input: {
    userId: string;
    kind: WalletEntryKind;
    amount: number;
    loanId?: string;
    transferId?: string;
  },
): Promise<void> {
  await db.insert(walletEntries).values({
    userId: input.userId,
    kind: input.kind,
    amount: Math.abs(input.amount),
    loanId: input.loanId,
    transferId: input.transferId,
  });
}

export async function debit(
  db: Db,
  input: {
    userId: string;
    kind: WalletEntryKind;
    amount: number;
    loanId?: string;
    transferId?: string;
  },
): Promise<void> {
  await db.insert(walletEntries).values({
    userId: input.userId,
    kind: input.kind,
    amount: -Math.abs(input.amount),
    loanId: input.loanId,
    transferId: input.transferId,
  });
}

const iso = (date: Date): string => date.toISOString();

export async function walletView(
  db: Db,
  config: Pick<ApiConfig, "integrations">,
  userId: string,
): Promise<WalletView> {
  const entries = await db
    .select()
    .from(walletEntries)
    .where(eq(walletEntries.userId, userId))
    .orderBy(desc(walletEntries.createdAt), desc(walletEntries.id));
  const transfers = await db
    .select()
    .from(walletTransfers)
    .where(eq(walletTransfers.userId, userId))
    .orderBy(desc(walletTransfers.createdAt), desc(walletTransfers.id));
  return {
    balance: entries.reduce((sum, row) => sum + row.amount, 0),
    topupAvailable: config.integrations.xendit !== null,
    entries: entries.map((row) => ({
      id: row.id,
      kind: row.kind,
      amount: row.amount,
      createdAt: iso(row.createdAt),
    })),
    transfers: transfers.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      amount: row.amount,
      qrString: row.qrString,
      bank: row.bank,
      accountHolder: row.accountHolder,
      accountLast4: row.accountLast4,
      failureCode: row.failureCode,
      createdAt: iso(row.createdAt),
    })),
  };
}

const xenditOf = (config: ApiConfig) => {
  if (!config.integrations.xendit) {
    throw new ApiError(409, "PAYMENT_PROVIDER_DISABLED");
  }
  return config.integrations.xendit;
};

const reference = (): string => `wt-${randomUUID()}`;

export async function startTopup(
  db: Db,
  config: ApiConfig,
  input: { userId: string; amount: number },
): Promise<{ id: string; qrString: string; amount: number }> {
  const xendit = xenditOf(config);
  const ref = reference();
  const qris = await createQrisPayment(xendit.secretKey, {
    referenceId: ref,
    amount: input.amount,
    description: "Isi saldo Lokartha",
  });
  const [row] = await db
    .insert(walletTransfers)
    .values({
      userId: input.userId,
      kind: "topup",
      amount: input.amount,
      status: "pending",
      referenceId: ref,
      providerId: qris.paymentRequestId,
      qrString: qris.qrString,
    })
    .returning();
  if (!row) throw new Error("wallet transfer insert returned no row");
  return { id: row.id, qrString: qris.qrString, amount: row.amount };
}

export async function simulateTopup(
  db: Db,
  config: ApiConfig,
  input: { userId: string; transferId: string },
): Promise<void> {
  const xendit = xenditOf(config);
  if (!config.demoTools) throw new NotFound();
  const [row] = await db
    .select()
    .from(walletTransfers)
    .where(
      and(
        eq(walletTransfers.id, input.transferId),
        eq(walletTransfers.userId, input.userId),
        eq(walletTransfers.kind, "topup"),
      ),
    );
  if (!row || !row.providerId) throw new NotFound();
  await simulatePayment(xendit.secretKey, row.providerId, row.amount);
}

const last4 = (accountNumber: string): string =>
  accountNumber.slice(-4).padStart(4, "*");

export async function requestWithdrawal(
  db: Db,
  config: ApiConfig,
  input: {
    userId: string;
    amount: number;
    bank: PayoutBank;
    accountNumber: string;
    accountHolder: string;
    nowMs: number;
  },
): Promise<{ id: string; status: string }> {
  const xendit = xenditOf(config);
  if (!(input.bank in PAYOUT_BANKS)) throw new InvalidRequest();
  if (!/^\d{5,20}$/.test(input.accountNumber)) throw new InvalidRequest();
  const ref = reference();
  const pending = await db.transaction(async (tx) => {
    await lockWallet(tx, input.userId);
    if ((await walletBalance(tx, input.userId)) < input.amount) {
      throw new ApiError(409, "INSUFFICIENT_BALANCE");
    }
    const [row] = await tx
      .insert(walletTransfers)
      .values({
        userId: input.userId,
        kind: "withdraw",
        amount: input.amount,
        status: "pending",
        referenceId: ref,
        bank: input.bank,
        accountHolder: input.accountHolder,
        accountLast4: last4(input.accountNumber),
      })
      .returning();
    if (!row) throw new Error("wallet transfer insert returned no row");
    await debit(tx, {
      userId: input.userId,
      kind: "withdraw",
      amount: input.amount,
      transferId: row.id,
    });
    return row;
  });

  try {
    const payout = await createPayout(xendit.secretKey, {
      referenceId: ref,
      amount: input.amount,
      bank: input.bank,
      accountNumber: input.accountNumber,
      accountHolder: input.accountHolder,
      description: "Tarik saldo Lokartha",
    });
    await db
      .update(walletTransfers)
      .set({ providerId: payout.id, updatedAt: new Date(input.nowMs) })
      .where(eq(walletTransfers.id, pending.id));
    return { id: pending.id, status: "pending" };
  } catch (error) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(walletTransfers)
        .where(eq(walletTransfers.id, pending.id))
        .for("update");
      if (!row || row.status !== "pending") return;
      await lockWallet(tx, input.userId);
      await credit(tx, {
        userId: input.userId,
        kind: "reversal",
        amount: row.amount,
        transferId: row.id,
      });
      await tx
        .update(walletTransfers)
        .set({
          status: "failed",
          failureCode:
            error instanceof XenditError ? error.code : "PAYOUT_FAILED",
          updatedAt: new Date(input.nowMs),
        })
        .where(eq(walletTransfers.id, row.id));
    });
    throw new ApiError(502, "PAYOUT_FAILED");
  }
}

/** A `payment.capture` for a `wt-` reference adds the money once. */
export async function settleWalletTopup(
  db: Db,
  input: { referenceId: string; amount: number; nowMs: number },
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [transfer] = await tx
        .select()
        .from(walletTransfers)
        .where(eq(walletTransfers.referenceId, input.referenceId))
        .for("update");
      if (
        !transfer ||
        transfer.kind !== "topup" ||
        transfer.status !== "pending"
      ) {
        return;
      }
      await lockWallet(tx, transfer.userId);
      await credit(tx, {
        userId: transfer.userId,
        kind: "topup",
        amount: input.amount > 0 ? input.amount : transfer.amount,
        transferId: transfer.id,
      });
      await tx
        .update(walletTransfers)
        .set({ status: "succeeded", updatedAt: new Date(input.nowMs) })
        .where(eq(walletTransfers.id, transfer.id));
    });
  } catch (error) {
    // A duplicate delivery is already settled.
    if (isUniqueViolation(error, ["wallet_entries_transfer_kind_key"])) return;
    throw error;
  }
}

/** `payout.failed` returns the money once; `payout.succeeded` marks it done. */
export async function settleWalletWithdrawal(
  db: Db,
  input: {
    referenceId: string;
    status: string;
    failureCode: string | null;
    nowMs: number;
  },
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [transfer] = await tx
        .select()
        .from(walletTransfers)
        .where(eq(walletTransfers.referenceId, input.referenceId))
        .for("update");
      if (
        !transfer ||
        transfer.kind !== "withdraw" ||
        transfer.status !== "pending"
      ) {
        return;
      }
      if (input.status === "SUCCEEDED") {
        await tx
          .update(walletTransfers)
          .set({ status: "succeeded", updatedAt: new Date(input.nowMs) })
          .where(eq(walletTransfers.id, transfer.id));
        return;
      }
      if (["FAILED", "REVERSED", "CANCELLED"].includes(input.status)) {
        await lockWallet(tx, transfer.userId);
        await credit(tx, {
          userId: transfer.userId,
          kind: "reversal",
          amount: transfer.amount,
          transferId: transfer.id,
        });
        await tx
          .update(walletTransfers)
          .set({
            status: "failed",
            failureCode: input.failureCode,
            updatedAt: new Date(input.nowMs),
          })
          .where(eq(walletTransfers.id, transfer.id));
      }
    });
  } catch (error) {
    if (isUniqueViolation(error, ["wallet_entries_transfer_kind_key"])) return;
    throw error;
  }
}
