/**
 * A borrower pays an installment from a saldo that lives on chain
 * (SALDO_ONCHAIN): their saldo wallet signs a transfer of what is owed to
 * custody, the relayer sends it, and once it is mined the payment is applied
 * exactly like one from the saldo ledger. Custody then repays the book, and
 * lenders' parts flow to their wallets. Nothing is recorded before the money
 * has really moved.
 */
import { and, eq } from "drizzle-orm";
import { type Address, getAddress, isAddressEqual } from "viem";
import { type Clock, systemClock } from "../clock";
import type { Db } from "../db/client";
import { directLoans } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import type { IdrxGateway } from "../integrations/idrx";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobReceipt } from "../relayer/jobs";
import type { DirectChain } from "./direct-chain";
import { applyPayment, owedNow } from "./direct-loans";
import {
  type SaldoAuthorization,
  type SaldoPermit,
  saldoPermit,
  saldoWalletOf,
} from "./saldo-onchain";

/** MockIDRX has 2 decimals. */
const UNITS = 100n;
const REPAY_KEY = /^wallet:([0-9a-f-]{36}):repay:([0-9a-f-]{36}):/;

/** What the saldo wallet signs to pay up to `amount` of the loan now. */
export async function repaymentPermit(
  db: Db,
  gateway: IdrxGateway,
  custody: Address,
  input: { loanId: string; userId: string; amount: number; nowMs: number },
): Promise<SaldoPermit & { amount: number }> {
  const owed = await owedNow(db, input);
  const take = Math.min(input.amount, owed.scheduled + owed.fee);
  if (take <= 0) throw new ApiError(409, "LOAN_NOT_ACTIVE");
  const permit = await saldoPermit(db, gateway, {
    userId: input.userId,
    action: "transfer",
    amount: take,
    nowMs: input.nowMs,
    to: custody,
  });
  return { ...permit, amount: take };
}

/** Queues the signed transfer; the page follows it at `/wallet-relay/:job`. */
export async function relayRepayment(
  db: Db,
  deps: { token: Address; custody: Address },
  input: {
    loanId: string;
    userId: string;
    amount: number;
    authorization: SaldoAuthorization;
    nowMs: number;
  },
): Promise<{ jobId: string }> {
  const { authorization: auth } = input;
  if (auth.validBefore * 1000 <= input.nowMs) {
    throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
  }
  const [loan] = await db
    .select({ id: directLoans.id, status: directLoans.status })
    .from(directLoans)
    .where(
      and(
        eq(directLoans.id, input.loanId),
        eq(directLoans.borrowerUserId, input.userId),
      ),
    );
  if (!loan) throw new NotFound();
  if (loan.status !== "active" && loan.status !== "defaulted") {
    throw new ApiError(409, "LOAN_NOT_ACTIVE");
  }
  const holder = await saldoWalletOf(db, input.userId);
  const job = await enqueue(db, {
    kind: "saldoRepay",
    idempotencyKey: `wallet:${input.userId}:repay:${loan.id}:${auth.nonce}`,
    sender: "relayer",
    address: deps.token,
    abi: "mockIdrx",
    functionName: "transferWithAuthorization",
    args: [
      holder,
      deps.custody,
      BigInt(input.amount) * UNITS,
      BigInt(auth.validAfter),
      BigInt(auth.validBefore),
      auth.nonce,
      auth.signature,
    ],
  });
  return { jobId: job.id };
}

/** What the mined transfer moved from `from` to custody, in token units. */
export function movedToCustody(
  receipt: JobReceipt,
  token: Address,
  from: Address,
  custody: Address,
): bigint {
  let total = 0n;
  for (const log of receipt.logs) {
    if (log.eventName !== "Transfer" || log.address !== getAddress(token)) {
      continue;
    }
    const args = log.args as Record<string, unknown>;
    if (
      typeof args.from === "string" &&
      typeof args.to === "string" &&
      isAddressEqual(args.from as Address, from) &&
      isAddressEqual(args.to as Address, custody)
    ) {
      total += BigInt(String(args.value));
    }
  }
  return total;
}

/**
 * Runs when the borrower's transfer is mined: applies the payment and hands
 * back, from custody, anything above what the loan still owed.
 */
export function saldoRepaidHandler(
  chain: Pick<DirectChain, "book" | "invoiceBook" | "idrx" | "custody">,
  clock: Clock = systemClock,
): JobHandler {
  return async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const match = REPAY_KEY.exec(job.idempotencyKey);
    if (!match) throw new Error("not a saldo repayment job");
    const [, userId, loanId] = match as unknown as [string, string, string];
    const holder = getAddress(String((job.args as unknown[])[0]));
    const units = movedToCustody(receipt, chain.idrx, holder, chain.custody);
    const amount = Number(units / UNITS);
    if (amount < 1) throw new Error("no transfer to custody in the receipt");
    const [loan] = await db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, loanId))
      .for("update");
    if (!loan) throw new Error("no direct loan for this repayment");
    let take = 0;
    if (loan.status === "active" || loan.status === "defaulted") {
      ({ take } = await applyPayment(db, loan, {
        userId,
        amount,
        nowMs: clock.nowMs(),
        chain: { ...chain, saldoOnchain: true },
        fromChain: true,
      }));
    }
    if (amount > take) {
      // Paid twice at once, or after the loan closed: the rest goes back.
      await enqueue(db, {
        kind: "saldoProof",
        idempotencyKey: `saldo-overpay:${job.id}`,
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        functionName: "transfer",
        args: [holder, BigInt(amount - take) * UNITS],
      });
    }
  };
}
