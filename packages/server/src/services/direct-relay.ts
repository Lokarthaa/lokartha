/**
 * Gasless wallet actions on the books. The lender's wallet only signs; the
 * relayer sends the transaction through the job queue, so the wallet needs no
 * ETH. Once the job is mined, the page records it through the same
 * `fund-wallet`, `claim-wallet` and `refund-wallet` endpoints as a
 * transaction the wallet sent itself: the receipt goes to the book and its
 * event names the wallet, which is all those checks ask.
 *
 * - Funding: the wallet signs an EIP-3009 `ReceiveWithAuthorization` to the
 *   book whose nonce the book derives from the loan and a salt, so the
 *   signature can fund this loan only, once.
 * - Returns and refunds: `claimFor` / `refundFor` (InvoiceBook: `claim`,
 *   `refundFor`) pay only the lender or the token's holder, so they need no
 *   signature at all.
 */
import { randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  toHex,
} from "viem";
import type { Db } from "../db/client";
import {
  directBookTokens,
  directContributions,
  directIdentities,
  directLoans,
  directWalletReservations,
  relayerJobs,
} from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { enqueue } from "../relayer/jobs";
import type { DirectChain } from "./direct-chain";
import {
  boundWalletOf,
  type FundingWallet,
  fundingWalletOf,
  unfilled,
} from "./direct-loans";

/** MockIDRX has 2 decimals. */
const UNITS = 100n;
/** How long a funding signature stays valid. */
export const SIGNATURE_TTL_S = 15 * 60;

const INTENTS = {
  cashflow: {
    fund: keccak256(toHex("Lokartha.DirectLoanBook.fund")),
  },
  invoice: {
    fund: keccak256(toHex("Lokartha.InvoiceBook.fund")),
  },
} as const;

/**
 * The nonce a signed funding must carry. DirectLoanBook derives it in
 * `fundNonce(id, aprBps, salt)`: the rate is part of it, so a signature made
 * for one rate cannot be sent with another. InvoiceBook has no rate:
 * `intentNonce(FUND_INTENT, id, salt)`.
 */
export function fundNonce(
  product: "cashflow" | "invoice",
  book: Address,
  chainLoanId: Hex,
  aprBps: number | null,
  salt: Hex,
): Hex {
  if (product === "invoice") {
    return keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "address" },
          { type: "bytes32" },
          { type: "bytes32" },
        ],
        [INTENTS.invoice.fund, book, chainLoanId, salt],
      ),
    );
  }
  if (aprBps === null) throw new Error("a cash-flow funding needs its rate");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint16" },
        { type: "bytes32" },
      ],
      [INTENTS.cashflow.fund, book, chainLoanId, aprBps, salt],
    ),
  );
}

type Product = "cashflow" | "invoice";
const productOf = (raw: string): Product =>
  raw === "invoice" ? "invoice" : "cashflow";

/** EIP-712 typed data for `eth_signTypedData_v4`; integers as decimal strings. */
export interface FundingPermit {
  /** The yearly rate it funds at, part of the nonce; null for an invoice. */
  aprBps: number | null;
  salt: Hex;
  validAfter: number;
  validBefore: number;
  units: string;
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: "ReceiveWithAuthorization";
    message: {
      from: Address;
      to: Address;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: Hex;
    };
  };
}

async function onBookLoan(db: Db, loanId: string) {
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!loan) throw new NotFound();
  if (!loan.chainLoanId || !loan.chainBook) {
    throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
  }
  return {
    ...loan,
    chainLoanId: loan.chainLoanId as Hex,
    chainBook: loan.chainBook as Address,
  };
}

/**
 * The caller's live reservation of exactly `amount` on the loan, or a 409. A
 * cash-flow reservation names the rate to fund at; if the loan was fixed at
 * another one since, it is refused (`RATE_MISMATCH`) before anything is signed.
 */
async function requireReservation(
  db: Db,
  loan: { product: string; aprBps: number | null },
  input: { loanId: string; userId: string; amount: number; nowMs: number },
): Promise<{ aprBps: number | null; expiresAtS: number }> {
  const [row] = await db
    .select({
      amount: directWalletReservations.amount,
      aprBps: directWalletReservations.aprBps,
      expiresAt: directWalletReservations.expiresAt,
    })
    .from(directWalletReservations)
    .where(
      and(
        eq(directWalletReservations.loanId, input.loanId),
        eq(directWalletReservations.lenderUserId, input.userId),
        isNull(directWalletReservations.consumedAt),
        gt(directWalletReservations.expiresAt, new Date(input.nowMs)),
      ),
    );
  if (row?.amount !== input.amount) {
    throw new ApiError(409, "RESERVATION_REQUIRED");
  }
  const expiresAtS = Math.floor(row.expiresAt.getTime() / 1000);
  if (productOf(loan.product) === "invoice") {
    return { aprBps: null, expiresAtS };
  }
  if (row.aprBps === null) throw new ApiError(409, "RESERVATION_REQUIRED");
  if (loan.aprBps !== null && loan.aprBps !== row.aprBps) {
    throw new ApiError(409, "RATE_MISMATCH");
  }
  return { aprBps: row.aprBps, expiresAtS };
}

/**
 * What the wallet signs to fund `amount` Rupiah of the loan without gas. Call
 * it after `fund-wallet/reserve`: the room must already be held.
 */
export async function fundingPermit(
  db: Db,
  chain: DirectChain,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    nowMs: number;
    /** Which wallet signs: the lender's own, or their saldo wallet. */
    via?: FundingWallet;
  },
): Promise<FundingPermit> {
  const loan = await onBookLoan(db, input.loanId);
  if (loan.borrowerUserId === input.userId) {
    throw new ApiError(409, "OWN_LOAN");
  }
  if (
    loan.status !== "open" ||
    loan.chainStatus !== "open" ||
    unfilled(loan, input.nowMs)
  ) {
    throw new ApiError(409, "LOAN_NOT_OPEN");
  }
  const { aprBps, expiresAtS } = await requireReservation(db, loan, input);
  const wallet = await fundingWalletOf(db, input.userId, input.via);
  const salt = toHex(randomBytes(32));
  const nowS = Math.floor(input.nowMs / 1000);
  const validAfter = nowS - 60;
  // Never outlives the room held for it: a signature still good after its
  // reservation lapsed could be sent at a rate another lender has since fixed.
  const validBefore = Math.min(nowS + SIGNATURE_TTL_S, expiresAtS);
  const value = (BigInt(input.amount) * UNITS).toString();
  return {
    aprBps,
    salt,
    validAfter,
    validBefore,
    units: value,
    typedData: {
      domain: {
        name: "Mock IDRX",
        version: "1",
        chainId: chain.chainId,
        verifyingContract: chain.idrx,
      },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: wallet,
        to: loan.chainBook,
        value,
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        nonce: fundNonce(
          productOf(loan.product),
          loan.chainBook,
          loan.chainLoanId,
          aprBps,
          salt,
        ),
      },
    },
  };
}

/**
 * Queues `fundWithAuthorization` for the caller's signed funding. The book
 * and the token check the signature; a bad one only makes the job revert.
 */
export async function relayWalletFunding(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    salt: Hex;
    validAfter: number;
    validBefore: number;
    signature: Hex;
    riskAccepted: boolean;
    nowMs: number;
    via?: FundingWallet;
  },
): Promise<{ jobId: string }> {
  if (!input.riskAccepted) throw new ApiError(409, "CONSENT_REQUIRED");
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  const loan = await onBookLoan(db, input.loanId);
  if (loan.borrowerUserId === input.userId) {
    throw new ApiError(409, "OWN_LOAN");
  }
  if (
    loan.status !== "open" ||
    loan.chainStatus !== "open" ||
    unfilled(loan, input.nowMs)
  ) {
    throw new ApiError(409, "LOAN_NOT_OPEN");
  }
  const { aprBps, expiresAtS } = await requireReservation(db, loan, input);
  if (input.validBefore * 1000 <= input.nowMs) {
    throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
  }
  // A signature that outlives its reservation is not sent: see `fundingPermit`.
  if (input.validBefore > expiresAtS) {
    throw new ApiError(409, "RESERVATION_REQUIRED");
  }
  const wallet = await fundingWalletOf(db, input.userId, input.via);
  const product = productOf(loan.product);
  const job = await enqueue(db, {
    kind: "walletRelay",
    idempotencyKey: `wallet:${input.userId}:fund:${loan.id}:${input.salt}`,
    sender: "relayer",
    address: loan.chainBook,
    abi: product === "invoice" ? "invoiceBook" : "directLoanBook",
    functionName: "fundWithAuthorization",
    args: [
      loan.chainLoanId,
      wallet,
      BigInt(input.amount) * UNITS,
      // The rate the lender signed for: the nonce commits to it.
      ...(aprBps === null ? [] : [aprBps]),
      {
        validAfter: BigInt(input.validAfter),
        validBefore: BigInt(input.validBefore),
        salt: input.salt,
        signature: input.signature,
      },
    ],
  });
  return { jobId: job.id };
}

/**
 * Queues a take for the caller's wallet: returns (`claim`) or a cancelled
 * request's share (`refund`). An invoice goes by share token, which must be
 * one of this loan's tokens funded by the caller.
 */
export async function relayWalletTake(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    kind: "claim" | "refund";
    tokenId?: string | undefined;
    nowMs: number;
  },
): Promise<{ jobId: string }> {
  const loan = await onBookLoan(db, input.loanId);
  const wallet = await boundWalletOf(db, input.userId);
  const invoice = productOf(loan.product) === "invoice";
  let args: unknown[];
  let functionName: string;
  if (invoice) {
    if (!input.tokenId || !/^\d{1,78}$/.test(input.tokenId)) {
      throw new InvalidRequest();
    }
    const [token] = await db
      .select({ id: directBookTokens.tokenId })
      .from(directBookTokens)
      .where(
        and(
          eq(directBookTokens.loanId, loan.id),
          eq(directBookTokens.tokenId, input.tokenId),
          eq(directBookTokens.lenderUserId, input.userId),
        ),
      );
    if (!token) throw new NotFound();
    functionName = input.kind === "claim" ? "claim" : "refundFor";
    args = [BigInt(input.tokenId)];
  } else {
    const [share] = await db
      .select({ id: directContributions.id })
      .from(directContributions)
      .where(
        and(
          eq(directContributions.loanId, loan.id),
          eq(directContributions.lenderUserId, input.userId),
          eq(directContributions.source, "wallet"),
        ),
      )
      .limit(1);
    if (!share) throw new NotFound();
    functionName = input.kind === "claim" ? "claimFor" : "refundFor";
    args = [loan.chainLoanId, wallet];
  }
  const job = await enqueue(db, {
    kind: "walletRelay",
    // A take can be repeated later (more returns arrive), so the key carries the time.
    idempotencyKey: `wallet:${input.userId}:${input.kind}:${loan.id}:${input.tokenId ?? "-"}:${input.nowMs}`,
    sender: "relayer",
    address: loan.chainBook,
    abi: invoice ? "invoiceBook" : "directLoanBook",
    functionName,
    args,
  });
  return { jobId: job.id };
}

/** Where a relayed job of the caller stands. Someone else's job is a 404. */
export async function walletRelayStatus(
  db: Db,
  input: { jobId: string; userId: string },
): Promise<{
  status: "pending" | "mined" | "failed";
  txHash: Hex | null;
}> {
  const [job] = await db
    .select({
      key: relayerJobs.idempotencyKey,
      status: relayerJobs.status,
      txHash: relayerJobs.txHash,
    })
    .from(relayerJobs)
    .where(eq(relayerJobs.id, input.jobId));
  if (!job?.key.startsWith(`wallet:${input.userId}:`)) throw new NotFound();
  const txHash = (job.txHash as Hex | null) ?? null;
  if (job.status === "confirmed") return { status: "mined", txHash };
  if (job.status === "reverted" || job.status === "failed") {
    return { status: "failed", txHash };
  }
  return { status: "pending", txHash };
}
