import { randomUUID } from "node:crypto";
import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  payoutLimit,
  readQris,
  type VirtualAccountBank,
  validPayoutNumber,
} from "@lokartha/shared";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  relayerJobs,
  type WALLET_ENTRY_KINDS,
  walletEntries,
  walletTransfers,
} from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import {
  createInvoice,
  createPayout,
  createQrisPayment,
  createVirtualAccount,
  findPayout,
  getInvoice,
  getPaymentRequest,
  getPayout,
  isRefusal,
  PAID_INVOICE,
  simulatePayment,
  XenditError,
} from "../integrations/xendit";

/** Top-ups are whole Rupiah inside this range. */
export const MIN_TOPUP = 10_000;
/** ASSUMPTION: enough to repay the largest invoice loan in one payment. */
export const MAX_TOPUP = 200_000_000;

/** Marks a top-up paid on Xendit's hosted page; `qrString` holds its address. */
export const CHECKOUT_SOURCE = "CHECKOUT";
/** Prefix of `bank` on a top-up made by virtual account. */
export const VA_SOURCE = "VA:";
/** Marks a top-up paid by scanning a QRIS code shown in the app. */
export const QRIS_SOURCE = "QRIS";
/** Marks a top-up that came from a USDC swap rather than from Xendit. */
export const SWAP_SOURCE = "USDC";

const HASH = /^0x[0-9a-fA-F]{64}$/;
/** A transaction hash, or null for anything else (a payment provider's id). */
export const chainHash = (value: string | null | undefined): string | null =>
  value && HASH.test(value) ? value.toLowerCase() : null;

export type WalletEntryKind = (typeof WALLET_ENTRY_KINDS)[number];

export interface WalletView {
  balance: number;
  topupAvailable: boolean;
  entries: Array<{
    id: string;
    kind: string;
    amount: number;
    /** The loan this movement belongs to, if any. */
    loanId: string | null;
    createdAt: string;
  }>;
  transfers: Array<{
    id: string;
    kind: string;
    /** A top-up made to pay a loan. */
    forLoan: boolean;
    status: string;
    amount: number;
    qrString: string | null;
    /** The virtual account to transfer to, for a top-up made that way. */
    accountNumber: string | null;
    /** The unpaid payment page of a top-up made that way. */
    paymentUrl: string | null;
    bank: string | null;
    accountHolder: string | null;
    accountLast4: string | null;
    failureCode: string | null;
    /** The chain transaction of an IDRX or USDC transfer; null otherwise. */
    txHash: string | null;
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
    /** When it happened; the database clock when left out. */
    at?: Date;
  },
): Promise<void> {
  await db.insert(walletEntries).values({
    ...(input.at ? { createdAt: input.at } : {}),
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
    /** When it happened; the database clock when left out. */
    at?: Date;
  },
): Promise<void> {
  await db.insert(walletEntries).values({
    ...(input.at ? { createdAt: input.at } : {}),
    userId: input.userId,
    kind: input.kind,
    amount: -Math.abs(input.amount),
    loanId: input.loanId,
    transferId: input.transferId,
  });
}

const iso = (date: Date): string => date.toISOString();

/** What the owner needs to see of how a movement is paid. */
function paymentOf(row: typeof walletTransfers.$inferSelect) {
  const checkout = row.bank === CHECKOUT_SOURCE;
  const account = row.bank?.startsWith(VA_SOURCE) === true;
  return {
    qrString: checkout || account ? null : row.qrString,
    accountNumber: account ? row.qrString : null,
    /** The way back to an unpaid payment page. */
    paymentUrl: checkout && row.status === "pending" ? row.qrString : null,
    bank: checkout ? null : (row.bank?.replace(VA_SOURCE, "") ?? null),
  };
}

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
  // Custody's mint or burn behind a saldo transfer (services/saldo-chain.ts).
  const proofs = new Map<string, string>();
  if (transfers.length > 0) {
    const jobs = await db
      .select({ key: relayerJobs.idempotencyKey, txHash: relayerJobs.txHash })
      .from(relayerJobs)
      .where(
        inArray(
          relayerJobs.idempotencyKey,
          transfers.map((row) => `saldo:${row.id}`),
        ),
      );
    for (const job of jobs) {
      const hash = chainHash(job.txHash);
      if (hash) proofs.set(job.key.slice("saldo:".length), hash);
    }
  }
  return {
    balance: entries.reduce((sum, row) => sum + row.amount, 0),
    topupAvailable: config.integrations.xendit !== null,
    entries: entries.map((row) => ({
      id: row.id,
      kind: row.kind,
      amount: row.amount,
      loanId: row.loanId,
      createdAt: iso(row.createdAt),
    })),
    transfers: transfers.map((row) => ({
      id: row.id,
      kind: row.kind,
      forLoan: row.referenceId.startsWith("wt-repay-"),
      status: row.status,
      amount: row.amount,
      ...paymentOf(row),
      accountHolder: row.accountHolder,
      accountLast4: row.accountLast4,
      failureCode: row.failureCode,
      txHash: chainHash(row.providerId) ?? proofs.get(row.id) ?? null,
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

/**
 * Money in: on Xendit's page, where the payer chooses how, or to a virtual
 * account at `bank` shown in the app (an invoice's buyer pays that way).
 */
export async function startTopup(
  db: Db,
  config: ApiConfig,
  input: {
    userId: string;
    amount: number;
    bank?: VirtualAccountBank;
    /** A QRIS code shown in the app, paid from any bank or e-wallet app. */
    qris?: boolean;
    /** The app page the payment page sends the payer back to. */
    returnUrl?: string;
    /** Says what the money pays for; a plain top-up when left out. */
    referenceId?: string;
    description?: string;
  },
): Promise<{
  id: string;
  amount: number;
  bank: VirtualAccountBank | null;
  accountNumber: string | null;
  paymentUrl: string | null;
  /** The QRIS payload to draw as a code; null for the other ways. */
  qrString: string | null;
}> {
  const xendit = xenditOf(config);
  const ref = input.referenceId ?? reference();
  const request = {
    referenceId: ref,
    amount: input.amount,
    description: input.description ?? "Isi saldo Lokartha",
  };
  let providerId: string;
  /** The page address or the account number: what the payer uses. */
  let code: string;
  if (input.qris) {
    const qr = await createQrisPayment(xendit.secretKey, request);
    providerId = qr.paymentRequestId;
    code = qr.qrString;
  } else if (input.bank) {
    const account = await createVirtualAccount(xendit.secretKey, {
      ...request,
      bank: input.bank,
    });
    providerId = account.paymentRequestId;
    code = account.accountNumber;
  } else {
    const invoice = await createInvoice(xendit.secretKey, {
      ...request,
      ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}),
    });
    providerId = invoice.id;
    code = invoice.url;
  }
  const [row] = await db
    .insert(walletTransfers)
    .values({
      userId: input.userId,
      kind: "topup",
      amount: input.amount,
      status: "pending",
      referenceId: ref,
      providerId,
      qrString: code,
      bank: input.qris
        ? QRIS_SOURCE
        : input.bank
          ? `${VA_SOURCE}${input.bank}`
          : CHECKOUT_SOURCE,
    })
    .returning();
  if (!row) throw new Error("wallet transfer insert returned no row");
  const page = !input.qris && !input.bank;
  return {
    id: row.id,
    amount: row.amount,
    bank: input.qris ? null : (input.bank ?? null),
    accountNumber: input.bank && !input.qris ? code : null,
    paymentUrl: page ? code : null,
    qrString: input.qris ? code : null,
  };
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
  // A payment page is simulated on the page itself.
  if (
    !row ||
    !row.providerId ||
    row.bank === SWAP_SOURCE ||
    row.bank === CHECKOUT_SOURCE
  ) {
    throw new NotFound();
  }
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
    bank: PayoutDestination;
    accountNumber: string;
    accountHolder: string;
    /** Shown to the recipient; not stored. */
    note?: string;
    nowMs: number;
  },
): Promise<{ id: string; status: string }> {
  const xendit = xenditOf(config);
  if (!(input.bank in PAYOUT_DESTINATIONS)) throw new InvalidRequest();
  if (!validPayoutNumber(input.bank, input.accountNumber)) {
    throw new InvalidRequest();
  }
  if (payoutLimit(input.bank, input.amount)) {
    throw new ApiError(422, "TRANSFER_LIMIT");
  }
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
        createdAt: new Date(input.nowMs),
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
      description: input.note ?? "Tarik saldo Lokartha",
    });
    await db
      .update(walletTransfers)
      .set({ providerId: payout.id, updatedAt: new Date(input.nowMs) })
      .where(eq(walletTransfers.id, pending.id));
    return { id: pending.id, status: "pending" };
  } catch (error) {
    // Giving the money back while Xendit may still send it would pay twice:
    // unless Xendit said no, it stays held and the next read asks by reference.
    if (!isRefusal(error)) {
      console.error(`payout of transfer ${pending.id} is unconfirmed`, error);
      return { id: pending.id, status: "pending" };
    }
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
          failureCode: error.code,
          updatedAt: new Date(input.nowMs),
        })
        .where(eq(walletTransfers.id, row.id));
    });
    throw new ApiError(502, "PAYOUT_FAILED");
  }
}

/**
 * A `payment.capture` for a `wt-` reference adds the money once. Answers what
 * was added, or null when there was nothing left to add.
 */
export async function settleWalletTopup(
  db: Db,
  input: { referenceId: string; amount: number; nowMs: number },
): Promise<{ userId: string; amount: number } | null> {
  try {
    return await db.transaction(async (tx) => {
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
        return null;
      }
      await lockWallet(tx, transfer.userId);
      const amount = input.amount > 0 ? input.amount : transfer.amount;
      await credit(tx, {
        userId: transfer.userId,
        kind: "topup",
        amount,
        transferId: transfer.id,
      });
      await tx
        .update(walletTransfers)
        .set({ status: "succeeded", updatedAt: new Date(input.nowMs) })
        .where(eq(walletTransfers.id, transfer.id));
      return { userId: transfer.userId, amount };
    });
  } catch (error) {
    // A duplicate delivery is already settled.
    if (isUniqueViolation(error, ["wallet_entries_transfer_kind_key"])) {
      return null;
    }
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

/** Pending movements checked with their provider on one read, newest first. */
const REFRESH_LIMIT = 5;

/**
 * Asks the provider about movements still pending, so a callback that never arrives
 * (a wrong webhook address, a sleeping tunnel) does not strand money. Settling
 * is shared with the webhook, so each movement lands once. A provider that
 * cannot be reached leaves everything pending for the next read.
 */
export async function refreshPendingTransfers(
  db: Db,
  config: Pick<ApiConfig, "integrations">,
  input: {
    userId: string;
    nowMs: number;
    /** Settles a paid code, which may also pay a loan. */
    settleTopup?: (
      db: Db,
      input: { referenceId: string; amount: number; nowMs: number },
    ) => Promise<unknown>;
    /** Settles a pending USDC swap from the chain. */
    swap?: (row: typeof walletTransfers.$inferSelect) => Promise<unknown>;
  },
): Promise<void> {
  const xendit = config.integrations.xendit;
  const pending = await db
    .select()
    .from(walletTransfers)
    .where(
      and(
        eq(walletTransfers.userId, input.userId),
        eq(walletTransfers.status, "pending"),
        // A transfer whose answer was lost has no provider id yet.
        or(
          isNotNull(walletTransfers.providerId),
          eq(walletTransfers.kind, "withdraw"),
        ),
      ),
    )
    .orderBy(desc(walletTransfers.createdAt))
    .limit(REFRESH_LIMIT);

  await Promise.all(
    pending.map(async (row) => {
      const settled = { referenceId: row.referenceId, nowMs: input.nowMs };
      const id = row.providerId as string;
      try {
        // Pay-outs to a wallet are settled against the token, not Xendit.
        if (row.bank === "IDRX") return;
        // A signed pay-out has no payout until its burn is mined (saldo-onchain.ts).
        if (row.referenceId.startsWith("wr-") && row.providerId === null) {
          return;
        }
        if (row.bank === SWAP_SOURCE && row.kind === "topup") {
          await input.swap?.(row);
          return;
        }
        if (!xendit) return;
        if (row.kind === "withdraw" && row.providerId === null) {
          await reconcilePayout(db, xendit.secretKey, row, input.nowMs);
          return;
        }
        if (row.kind === "withdraw") {
          const payout = await getPayout(xendit.secretKey, id);
          await settleWalletWithdrawal(db, { ...settled, ...payout });
          return;
        }
        const checkout = row.bank === CHECKOUT_SOURCE;
        const payment = checkout
          ? await getInvoice(xendit.secretKey, id)
          : await getPaymentRequest(xendit.secretKey, id);
        const paid = checkout ? PAID_INVOICE : ["SUCCEEDED"];
        if (paid.includes(payment.status)) {
          await (input.settleTopup ?? settleWalletTopup)(db, {
            ...settled,
            amount: payment.amount,
          });
        } else if (DEAD_PAYMENT.includes(payment.status)) {
          await db
            .update(walletTransfers)
            .set({
              status: "failed",
              failureCode: payment.status,
              updatedAt: new Date(input.nowMs),
            })
            .where(
              and(
                eq(walletTransfers.id, row.id),
                eq(walletTransfers.status, "pending"),
              ),
            );
        }
      } catch (error) {
        console.error(`wallet transfer ${row.id} could not be checked`, error);
      }
    }),
  );
}

const DEAD_PAYMENT = ["FAILED", "CANCELED", "EXPIRED"];

/** ASSUMPTION: a payout Xendit still does not list after this was never made. */
const NEVER_SENT_MS = 3_600_000;

/** Settles a payout whose answer was lost, from what Xendit lists for it. */
async function reconcilePayout(
  db: Db,
  secretKey: string,
  row: typeof walletTransfers.$inferSelect,
  nowMs: number,
): Promise<void> {
  const found = await findPayout(secretKey, row.referenceId);
  const settled = { referenceId: row.referenceId, nowMs };
  if (found) {
    await db
      .update(walletTransfers)
      .set({ providerId: found.id, updatedAt: new Date(nowMs) })
      .where(eq(walletTransfers.id, row.id));
    await settleWalletWithdrawal(db, { ...settled, ...found });
  } else if (nowMs - row.createdAt.getTime() > NEVER_SENT_MS) {
    await settleWalletWithdrawal(db, {
      ...settled,
      status: "FAILED",
      failureCode: "NOT_SENT",
    });
  }
}

/** Marks a simulated QRIS payment in `wallet_transfers.bank`. */
export const QRIS_SIMULATION = "QRIS_SIMULASI";

/**
 * Demo only: "pays" a merchant's QRIS code from the saldo. No money leaves
 * Lokartha and no merchant is paid: the saldo goes down and the history shows
 * the merchant. The route serves it only with LENDING_DEMO_TOOLS on.
 */
export async function payQrisSimulated(
  db: Db,
  input: { userId: string; payload: string; amount: number; nowMs: number },
): Promise<{ id: string; merchantName: string; amount: number }> {
  const qris = readQris(input.payload);
  if (!qris) throw new ApiError(422, "QRIS_INVALID");
  if (qris.amount !== null && qris.amount !== input.amount) {
    throw new InvalidRequest();
  }
  return db.transaction(async (tx) => {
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
        status: "succeeded",
        referenceId: reference(),
        bank: QRIS_SIMULATION,
        accountHolder: qris.merchantName.slice(0, 60),
        createdAt: new Date(input.nowMs),
      })
      .returning();
    if (!row) throw new Error("wallet transfer insert returned no row");
    await debit(tx, {
      userId: input.userId,
      kind: "withdraw",
      amount: input.amount,
      transferId: row.id,
    });
    return { id: row.id, merchantName: qris.merchantName, amount: row.amount };
  });
}
