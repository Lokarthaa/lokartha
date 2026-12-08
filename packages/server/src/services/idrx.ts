import { randomUUID } from "node:crypto";
import { and, eq, notLike } from "drizzle-orm";
import { type Address, getAddress, type Hex, keccak256, toBytes } from "viem";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import { users, walletTransfers } from "../db/schema";
import { ApiError } from "../errors";
import { type IdrxGateway, IdrxRefused } from "../integrations/idrx";
import { credit, debit, lockWallet, walletBalance } from "./wallet";

/** Marks a movement made with the user's own wallet: MockIDRX in or out, not Xendit. */
export const IDRX_SOURCE = "IDRX";

/** MockIDRX has 2 decimals, so one Rupiah is 100 units. */
const UNITS_PER_RUPIAH = 100n;

export function requireIdrx(gateway: IdrxGateway | null): IdrxGateway {
  if (!gateway) throw new ApiError(409, "CHAIN_UNAVAILABLE");
  return gateway;
}

/** The wallet the user connected and bound, outside Lokartha. */
export async function boundWallet(db: Db, userId: string) {
  const [row] = await db
    .select({ walletAddress: users.walletAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.walletAddress) throw new ApiError(409, "WALLET_NOT_BOUND");
  return getAddress(row.walletAddress);
}

/**
 * The saldo as the chain holds it: the IDRX in the user's Lokartha wallet, in
 * whole Rupiah. Zero until that wallet is bound.
 */
export async function saldoOnChain(
  db: Db,
  gateway: IdrxGateway,
  userId: string,
): Promise<{ address: string | null; balance: number }> {
  const [row] = await db
    .select({ saldoAddress: users.saldoAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.saldoAddress) return { address: null, balance: 0 };
  const address = getAddress(row.saldoAddress);
  const units = await gateway.balanceOf(address);
  return { address, balance: Number(units / UNITS_PER_RUPIAH) };
}

/**
 * Counts an IDRX transfer the user made from their bound wallet into custody as saldo. Safe to
 * repeat: one transaction is credited once, and a repeat reports the first answer.
 */
export async function creditDeposit(
  db: Db,
  gateway: IdrxGateway,
  input: {
    userId: string;
    txHash: Hex;
    nowMs: number;
    /** Where the deposit went: custody unless the saldo is on chain (its saldo wallet). */
    into?: Address;
  },
): Promise<{ id: string; amount: number; status: "succeeded" }> {
  const wallet = await boundWallet(db, input.userId);
  const referenceId = `idrx-${input.txHash.toLowerCase()}`;
  const [earlier] = await db
    .select()
    .from(walletTransfers)
    .where(eq(walletTransfers.referenceId, referenceId));
  if (earlier) {
    if (earlier.userId !== input.userId) {
      throw new ApiError(403, "DEPOSIT_NOT_YOURS");
    }
    return { id: earlier.id, amount: earlier.amount, status: "succeeded" };
  }
  const deposit = await gateway.deposit(input.txHash, input.into);
  if (!deposit) throw new ApiError(409, "DEPOSIT_NOT_FOUND");
  if (getAddress(deposit.from) !== wallet) {
    throw new ApiError(403, "DEPOSIT_NOT_YOURS");
  }
  const amount = Number(deposit.units / UNITS_PER_RUPIAH);
  if (amount < 1) throw new ApiError(409, "DEPOSIT_NOT_FOUND");
  try {
    return await db.transaction(async (tx) => {
      await lockWallet(tx, input.userId);
      const [row] = await tx
        .insert(walletTransfers)
        .values({
          userId: input.userId,
          kind: "topup",
          amount,
          status: "succeeded",
          referenceId,
          providerId: input.txHash,
          bank: IDRX_SOURCE,
          createdAt: new Date(input.nowMs),
        })
        .returning();
      if (!row) throw new Error("wallet transfer insert returned no row");
      await credit(tx, {
        userId: input.userId,
        kind: "topup",
        amount,
        transferId: row.id,
      });
      return { id: row.id, amount, status: "succeeded" as const };
    });
  } catch (error) {
    // The same transaction submitted twice at once: the other call credited it.
    if (isUniqueViolation(error, ["wallet_transfers_reference_id_unique"])) {
      const [now] = await db
        .select()
        .from(walletTransfers)
        .where(eq(walletTransfers.referenceId, referenceId));
      if (now && now.userId === input.userId) {
        return { id: now.id, amount: now.amount, status: "succeeded" };
      }
      throw new ApiError(403, "DEPOSIT_NOT_YOURS");
    }
    throw error;
  }
}

const refOf = (referenceId: string): Hex => keccak256(toBytes(referenceId));

/** Gives a pay-out's saldo back, once, and marks it failed. */
async function refund(
  db: Db,
  transferId: string,
  userId: string,
  nowMs: number,
) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(walletTransfers)
      .where(
        and(
          eq(walletTransfers.id, transferId),
          eq(walletTransfers.status, "pending"),
        ),
      )
      .for("update");
    if (!row) return;
    await lockWallet(tx, userId);
    await credit(tx, {
      userId,
      kind: "reversal",
      amount: row.amount,
      transferId: row.id,
    });
    await tx
      .update(walletTransfers)
      .set({
        status: "failed",
        failureCode: "CHAIN_FAILED",
        updatedAt: new Date(nowMs),
      })
      .where(eq(walletTransfers.id, row.id));
  });
}

/**
 * Sends saldo back to the user's own bound wallet as MockIDRX. The saldo is held while the chain
 * answers; if the answer is lost it stays held and {@link settleWalletPayouts} decides later.
 */
export async function withdrawToWallet(
  db: Db,
  gateway: IdrxGateway,
  input: { userId: string; amount: number; nowMs: number },
): Promise<{ id: string; status: "succeeded" | "pending"; txHash?: Hex }> {
  const wallet = await boundWallet(db, input.userId);
  const referenceId = `idrx-out-${randomUUID()}`;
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
        referenceId,
        bank: IDRX_SOURCE,
        accountLast4: wallet.slice(-4),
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
    const hash = await gateway.payOut(
      wallet,
      BigInt(input.amount) * UNITS_PER_RUPIAH,
      refOf(referenceId),
    );
    await db
      .update(walletTransfers)
      .set({
        status: "succeeded",
        providerId: hash,
        updatedAt: new Date(input.nowMs),
      })
      .where(eq(walletTransfers.id, pending.id));
    return { id: pending.id, status: "succeeded", txHash: hash };
  } catch (error) {
    if (error instanceof IdrxRefused) {
      await refund(db, pending.id, input.userId, input.nowMs);
      throw new ApiError(502, "PAYOUT_FAILED");
    }
    console.error(`wallet pay-out ${pending.id} is unconfirmed`, error);
    return { id: pending.id, status: "pending" };
  }
}

/** A pay-out whose answer was lost, and still unminted after this, was never sent. */
const NEVER_SENT_MS = 10 * 60_000;

/** Settles this user's pay-outs to a wallet that were left unconfirmed, by asking the token. */
export async function settleWalletPayouts(
  db: Db,
  gateway: IdrxGateway,
  input: { userId: string; nowMs: number },
): Promise<void> {
  const rows = await db
    .select()
    .from(walletTransfers)
    .where(
      and(
        eq(walletTransfers.userId, input.userId),
        eq(walletTransfers.kind, "withdraw"),
        eq(walletTransfers.bank, IDRX_SOURCE),
        eq(walletTransfers.status, "pending"),
        // Signed on chain by the saldo wallet: settled by saldo-onchain.ts.
        notLike(walletTransfers.referenceId, "wr-%"),
      ),
    );
  for (const row of rows) {
    try {
      if (await gateway.minted(refOf(row.referenceId))) {
        await db
          .update(walletTransfers)
          .set({ status: "succeeded", updatedAt: new Date(input.nowMs) })
          .where(eq(walletTransfers.id, row.id));
      } else if (input.nowMs - row.createdAt.getTime() > NEVER_SENT_MS) {
        await refund(db, row.id, input.userId, input.nowMs);
      }
    } catch (error) {
      console.error(`wallet pay-out ${row.id} could not be checked`, error);
    }
  }
}
