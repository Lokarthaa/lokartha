/**
 * Money out of a saldo that lives on chain (SALDO_ONCHAIN): the user's
 * Lokartha wallet signs, Lokartha's relayer sends, and the user pays no gas.
 *
 * - To a bank or e-wallet (a withdrawal, a supplier): the wallet signs
 *   `RedeemWithAuthorization`, the relayer burns the IDRX, and only once the
 *   burn is mined does Xendit get the payout. A payout Xendit pays settles
 *   the redemption; one it refuses reverses it, minting the IDRX back.
 * - A QRIS payment (a simulation): burned the same way and settled at once.
 * - To the user's own connected wallet: `TransferWithAuthorization`.
 *
 * `wallet_transfers` keeps the history; the chain holds the money. Every such
 * transfer's reference starts with {@link SIGNED_PREFIX}, and its signed call
 * is the relayer job `saldo:<transferId>`, which is also its proof.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  payoutLimit,
  readQris,
  validPayoutNumber,
} from "@lokartha/shared";
import { and, asc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import { type Address, getAddress, type Hex, toHex } from "viem";
import type { ApiConfig } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { relayerJobs, users, walletTransfers } from "../db/schema";
import { ApiError, InvalidRequest } from "../errors";
import type { IdrxGateway } from "../integrations/idrx";
import { createPayout, isRefusal } from "../integrations/xendit";
import { logger } from "../logger";
import { enqueue, type JobReceipt } from "../relayer/jobs";
import { boundWallet, IDRX_SOURCE } from "./idrx";
import { saldoProofKey } from "./saldo-chain";
import { credit, debit, lockWallet, QRIS_SIMULATION } from "./wallet";

/** Marks a transfer the saldo wallet signed: its money moves on chain. */
export const SIGNED_PREFIX = "wr-";
/** MockIDRX has 2 decimals. */
const UNITS = 100n;
/** How long a signature stays valid. */
const SIGNATURE_TTL_S = 10 * 60;
/** How many transfers one pass moves on. */
const BATCH = 25;

/** The relayer job that closes a redemption: settle it, or reverse it. */
export const saldoCloseKey = (transferId: string): string =>
  `saldo-close:${transferId}`;

export type SaldoAction = "redeem" | "transfer";

export interface SaldoAuthorization {
  validAfter: number;
  validBefore: number;
  nonce: Hex;
  signature: Hex;
}

/** EIP-712 typed data for the wallet to sign; integers as decimal strings. */
export interface SaldoPermit {
  validAfter: number;
  validBefore: number;
  nonce: Hex;
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: "RedeemWithAuthorization" | "TransferWithAuthorization";
    message: Record<string, string>;
  };
}

/** The account's Lokartha wallet, whose IDRX is the saldo. */
export async function saldoWalletOf(db: Db, userId: string): Promise<Address> {
  const [row] = await db
    .select({ saldoAddress: users.saldoAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.saldoAddress) throw new ApiError(409, "SALDO_WALLET_NOT_BOUND");
  return getAddress(row.saldoAddress);
}

async function requireBalance(
  gateway: IdrxGateway,
  holder: Address,
  amount: number,
): Promise<void> {
  if ((await gateway.balanceOf(holder)) < BigInt(amount) * UNITS) {
    throw new ApiError(409, "INSUFFICIENT_BALANCE");
  }
}

const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

/**
 * What the saldo wallet signs to move `amount` Rupiah out: a redeem (to a
 * bank, an e-wallet or a QRIS merchant) or a transfer to the account's own
 * connected wallet.
 */
export async function saldoPermit(
  db: Db,
  gateway: IdrxGateway,
  input: {
    userId: string;
    action: SaldoAction;
    amount: number;
    nowMs: number;
    /** A transfer's payee: the user's connected wallet unless given (custody, for a repayment). */
    to?: Address;
  },
): Promise<SaldoPermit> {
  const holder = await saldoWalletOf(db, input.userId);
  await requireBalance(gateway, holder, input.amount);
  const nowS = Math.floor(input.nowMs / 1000);
  const validAfter = nowS - 60;
  const validBefore = nowS + SIGNATURE_TTL_S;
  const nonce = toHex(randomBytes(32));
  const value = (BigInt(input.amount) * UNITS).toString();
  const domain = {
    name: "Mock IDRX",
    version: "1",
    chainId: gateway.chainId,
    verifyingContract: gateway.token,
  };
  const window = {
    validAfter: validAfter.toString(),
    validBefore: validBefore.toString(),
    nonce,
  };
  const windowTypes = [
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ];
  if (input.action === "redeem") {
    return {
      validAfter,
      validBefore,
      nonce,
      typedData: {
        domain,
        types: {
          EIP712Domain: DOMAIN_TYPE,
          RedeemWithAuthorization: [
            { name: "holder", type: "address" },
            { name: "amount", type: "uint256" },
            ...windowTypes,
          ],
        },
        primaryType: "RedeemWithAuthorization",
        message: { holder, amount: value, ...window },
      },
    };
  }
  const to = input.to ?? (await boundWallet(db, input.userId));
  return {
    validAfter,
    validBefore,
    nonce,
    typedData: {
      domain,
      types: {
        EIP712Domain: DOMAIN_TYPE,
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          ...windowTypes,
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: holder, to, value, ...window },
    },
  };
}

export type SignedDestination =
  | {
      kind: "bank";
      bank: PayoutDestination;
      accountNumber: string;
      accountHolder: string;
      note?: string;
    }
  | { kind: "qris"; payload: string }
  | { kind: "wallet" };

interface PayoutDetails {
  accountNumber: string;
  note?: string;
}

/**
 * Starts a pay-out the saldo wallet signed: records it and queues its signed
 * call. The token checks the signature and the balance; a bad one only makes
 * the call revert, and the transfer then fails with nothing moved.
 */
export async function startSignedPayout(
  db: Db,
  deps: {
    gateway: IdrxGateway;
    columnKey: Uint8Array;
  },
  input: {
    userId: string;
    amount: number;
    destination: SignedDestination;
    authorization: SaldoAuthorization;
    nowMs: number;
  },
): Promise<{ id: string; status: "pending" }> {
  const { destination, authorization: auth } = input;
  if (auth.validBefore * 1000 <= input.nowMs) {
    throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
  }
  const holder = await saldoWalletOf(db, input.userId);

  let shown: {
    bank: string;
    accountHolder: string | null;
    accountLast4: string | null;
    payoutEnc: string | null;
  };
  if (destination.kind === "bank") {
    if (!(destination.bank in PAYOUT_DESTINATIONS)) throw new InvalidRequest();
    if (!validPayoutNumber(destination.bank, destination.accountNumber)) {
      throw new InvalidRequest();
    }
    if (payoutLimit(destination.bank, input.amount)) {
      throw new ApiError(422, "TRANSFER_LIMIT");
    }
    const details: PayoutDetails = {
      accountNumber: destination.accountNumber,
      ...(destination.note ? { note: destination.note } : {}),
    };
    shown = {
      bank: destination.bank,
      accountHolder: destination.accountHolder,
      accountLast4: destination.accountNumber.slice(-4).padStart(4, "*"),
      payoutEnc: encryptJson(deps.columnKey, details),
    };
  } else if (destination.kind === "qris") {
    const qris = readQris(destination.payload);
    if (!qris) throw new ApiError(422, "QRIS_INVALID");
    if (qris.amount !== null && qris.amount !== input.amount) {
      throw new InvalidRequest();
    }
    shown = {
      bank: QRIS_SIMULATION,
      accountHolder: qris.merchantName.slice(0, 60),
      accountLast4: null,
      payoutEnc: null,
    };
  } else {
    const to = await boundWallet(db, input.userId);
    shown = {
      bank: IDRX_SOURCE,
      accountHolder: null,
      accountLast4: to.slice(-4),
      payoutEnc: null,
    };
  }
  await requireBalance(deps.gateway, holder, input.amount);

  const value = BigInt(input.amount) * UNITS;
  return db.transaction(async (tx) => {
    await lockWallet(tx, input.userId);
    const [row] = await tx
      .insert(walletTransfers)
      .values({
        userId: input.userId,
        kind: "withdraw",
        amount: input.amount,
        status: "pending",
        referenceId: `${SIGNED_PREFIX}${randomUUID()}`,
        ...shown,
        createdAt: new Date(input.nowMs),
      })
      .returning();
    if (!row) throw new Error("wallet transfer insert returned no row");
    // History only: the saldo is the chain balance.
    await debit(tx, {
      userId: input.userId,
      kind: "withdraw",
      amount: input.amount,
      transferId: row.id,
    });
    const window = [
      BigInt(auth.validAfter),
      BigInt(auth.validBefore),
      auth.nonce,
      auth.signature,
    ] as const;
    await enqueue(tx, {
      kind: "saldoRelay",
      idempotencyKey: saldoProofKey(row.id),
      sender: "relayer",
      address: deps.gateway.token,
      abi: "mockIdrx",
      ...(destination.kind === "wallet"
        ? {
            functionName: "transferWithAuthorization",
            args: [
              holder,
              await boundWallet(tx, input.userId),
              value,
              ...window,
            ],
          }
        : {
            functionName: "redeemWithAuthorization",
            args: [holder, value, ...window],
          }),
    });
    return { id: row.id, status: "pending" as const };
  });
}

/** The redemption a mined `redeemWithAuthorization` opened, read from its receipt. */
function redemptionOf(receipt: unknown, token: Address): Hex | null {
  const logs = (receipt as JobReceipt | null)?.logs ?? [];
  for (const log of logs) {
    if (log.eventName !== "Redeemed" || log.address !== getAddress(token)) {
      continue;
    }
    const id = (log.args as Record<string, unknown> | null)?.redemptionId;
    if (typeof id === "string") return id as Hex;
  }
  return null;
}

/** Gives a signed pay-out's history back and marks it failed, once. */
async function failTransfer(
  db: Db,
  transferId: string,
  failureCode: string,
  nowMs: number,
): Promise<void> {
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
    await lockWallet(tx, row.userId);
    await credit(tx, {
      userId: row.userId,
      kind: "reversal",
      amount: row.amount,
      transferId: row.id,
    });
    await tx
      .update(walletTransfers)
      .set({
        status: "failed",
        failureCode,
        payoutEnc: null,
        updatedAt: new Date(nowMs),
      })
      .where(eq(walletTransfers.id, row.id));
  });
}

/**
 * Moves signed pay-outs on: a mined burn becomes a Xendit payout (or, for a
 * QRIS payment or a transfer to the user's wallet, a finished transfer); a
 * reverted one fails with nothing taken. Then each redemption whose payout
 * ended is closed on chain: settled when paid, reversed (the IDRX minted back
 * to the wallet) when not. Safe to run at any time and more than once.
 */
export async function advanceSaldoPayouts(
  db: Db,
  deps: {
    config: Pick<ApiConfig, "integrations" | "columnKey">;
    token: Address;
    nowMs: number;
    /** Only this user's transfers, for a page that waits on them. */
    userId?: string;
  },
): Promise<void> {
  const own = deps.userId ? eq(walletTransfers.userId, deps.userId) : sql`true`;
  const waiting = await db
    .select({ transfer: walletTransfers, job: relayerJobs })
    .from(walletTransfers)
    .innerJoin(
      relayerJobs,
      eq(
        relayerJobs.idempotencyKey,
        sql`'saldo:' || ${walletTransfers.id}::text`,
      ),
    )
    .where(
      and(
        like(walletTransfers.referenceId, `${SIGNED_PREFIX}%`),
        eq(walletTransfers.status, "pending"),
        isNull(walletTransfers.providerId),
        inArray(relayerJobs.status, ["confirmed", "reverted", "failed"]),
        own,
      ),
    )
    .orderBy(asc(walletTransfers.createdAt))
    .limit(BATCH);

  for (const { transfer, job } of waiting) {
    try {
      if (job.status !== "confirmed") {
        await failTransfer(db, transfer.id, "CHAIN_FAILED", deps.nowMs);
        continue;
      }
      if (transfer.bank === QRIS_SIMULATION || transfer.bank === IDRX_SOURCE) {
        await db
          .update(walletTransfers)
          .set({ status: "succeeded", updatedAt: new Date(deps.nowMs) })
          .where(
            and(
              eq(walletTransfers.id, transfer.id),
              eq(walletTransfers.status, "pending"),
            ),
          );
        continue;
      }
      const xendit = deps.config.integrations.xendit;
      if (!xendit || !transfer.payoutEnc || !transfer.bank) {
        // Nowhere to pay it: the burn is reversed below.
        await failTransfer(db, transfer.id, "PAYOUT_UNAVAILABLE", deps.nowMs);
        continue;
      }
      const details = decryptJson<PayoutDetails>(
        deps.config.columnKey,
        transfer.payoutEnc,
      );
      try {
        // The reference is Xendit's idempotency key: a retry never pays twice.
        const payout = await createPayout(xendit.secretKey, {
          referenceId: transfer.referenceId,
          amount: transfer.amount,
          bank: transfer.bank as PayoutDestination,
          accountNumber: details.accountNumber,
          accountHolder: transfer.accountHolder ?? "",
          description: details.note ?? "Tarik saldo Lokartha",
        });
        await db
          .update(walletTransfers)
          .set({
            providerId: payout.id,
            payoutEnc: null,
            updatedAt: new Date(deps.nowMs),
          })
          .where(eq(walletTransfers.id, transfer.id));
      } catch (error) {
        if (!isRefusal(error)) throw error; // Unknown: asked again next pass.
        await failTransfer(db, transfer.id, error.code, deps.nowMs);
      }
    } catch (error) {
      logger.error("saldo_payout_advance_failed", {
        transferId: transfer.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  // Redemptions whose payout ended and that are not closed yet.
  const ended = await db
    .select({ transfer: walletTransfers, job: relayerJobs })
    .from(walletTransfers)
    .innerJoin(
      relayerJobs,
      eq(
        relayerJobs.idempotencyKey,
        sql`'saldo:' || ${walletTransfers.id}::text`,
      ),
    )
    .where(
      and(
        like(walletTransfers.referenceId, `${SIGNED_PREFIX}%`),
        inArray(walletTransfers.status, ["succeeded", "failed"]),
        eq(relayerJobs.status, "confirmed"),
        eq(relayerJobs.functionName, "redeemWithAuthorization"),
        sql`not exists (select 1 from ${relayerJobs} closing where closing.idempotency_key = 'saldo-close:' || ${walletTransfers.id}::text)`,
        own,
      ),
    )
    .orderBy(asc(walletTransfers.createdAt))
    .limit(BATCH);
  for (const { transfer, job } of ended) {
    const redemptionId = redemptionOf(job.receipt, deps.token);
    if (!redemptionId) {
      logger.error("saldo_redemption_missing", { transferId: transfer.id });
      continue;
    }
    await enqueue(db, {
      kind: "saldoProof",
      idempotencyKey: saldoCloseKey(transfer.id),
      sender: "bridge",
      address: deps.token,
      abi: "mockIdrx",
      functionName:
        transfer.status === "succeeded"
          ? "settleRedemption"
          : "reverseRedemption",
      args: [redemptionId],
    });
  }
}
