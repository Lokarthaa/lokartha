/**
 * A lender funds, from a saldo that lives on chain (SALDO_ONCHAIN), a request
 * that is not on the loan book: one opened before the cutover, or one the
 * book cannot hold. Their saldo wallet signs a transfer to custody, the
 * relayer sends it, and once it is mined the share is recorded exactly like a
 * saldo share. If the request filled up or closed meanwhile, custody sends
 * the money back. A request on the book is funded on the book instead
 * (`fund-wallet` with `via: "saldo"`).
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import { type Clock, systemClock } from "../clock";
import type { Db } from "../db/client";
import { directContributions, directLoans } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import type { IdrxGateway } from "../integrations/idrx";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { checkDirectFunding, fundDirectLoan } from "./direct-loans";
import {
  type SaldoAuthorization,
  type SaldoPermit,
  saldoPermit,
  saldoWalletOf,
} from "./saldo-onchain";
import { movedToCustody } from "./saldo-repay";

const UNITS = 100n;
/**
 * The key of a custody funding job. The rate the lender signed off on rides in
 * it (`r900`), so the handler that records the share, once the transfer is
 * mined, funds at that rate and no other. A job queued before rates have none.
 */
const FUND_KEY = /^wallet:([0-9a-f-]{36}):fund:([0-9a-f-]{36}):(?:r(\d+):)?/;

/** Refuses a request that is on the book: that one is funded there. */
async function offBook(db: Db, loanId: string): Promise<void> {
  const [loan] = await db
    .select({
      chainLoanId: directLoans.chainLoanId,
      chainStatus: directLoans.chainStatus,
    })
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!loan) throw new NotFound();
  if (
    loan.chainLoanId &&
    (loan.chainStatus === "opening" || loan.chainStatus === "open")
  ) {
    throw new ApiError(409, "LOAN_ON_CHAIN");
  }
}

/** What the saldo wallet signs to fund `amount` of a request off the book. */
export async function custodyFundingPermit(
  db: Db,
  gateway: IdrxGateway,
  custody: Address,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    /** The rate it lends at: the first lender names it, the rest join at it. */
    aprBps?: number | undefined;
    nowMs: number;
  },
): Promise<SaldoPermit> {
  await offBook(db, input.loanId);
  await checkDirectFunding(db, input);
  return saldoPermit(db, gateway, {
    userId: input.userId,
    action: "transfer",
    amount: input.amount,
    nowMs: input.nowMs,
    to: custody,
  });
}

/** Queues the signed transfer; the page follows it at `/wallet-relay/:job`. */
export async function relayCustodyFunding(
  db: Db,
  deps: { token: Address; custody: Address },
  input: {
    loanId: string;
    userId: string;
    amount: number;
    /** The rate it lends at: checked now, and again when the transfer is mined. */
    aprBps?: number | undefined;
    riskAccepted: boolean;
    authorization: SaldoAuthorization;
    nowMs: number;
  },
): Promise<{ jobId: string }> {
  if (!input.riskAccepted) throw new ApiError(409, "CONSENT_REQUIRED");
  const { authorization: auth } = input;
  if (auth.validBefore * 1000 <= input.nowMs) {
    throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
  }
  await offBook(db, input.loanId);
  await checkDirectFunding(db, input);
  const holder = await saldoWalletOf(db, input.userId);
  const job = await enqueue(db, {
    kind: "saldoFund",
    idempotencyKey: `wallet:${input.userId}:fund:${input.loanId}:${
      input.aprBps === undefined ? "" : `r${input.aprBps}:`
    }${auth.nonce}`,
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

/**
 * Runs when the lender's transfer is mined: records the share, or sends the
 * money back from custody when the request can no longer take it.
 */
export function saldoFundedHandler(
  chain: { idrx: Address; custody: Address },
  clock: Clock = systemClock,
): JobHandler {
  return async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const match = FUND_KEY.exec(job.idempotencyKey);
    if (!match) throw new Error("not a saldo funding job");
    const [, userId, loanId, rate] = match as unknown as [
      string,
      string,
      string,
      string | undefined,
    ];
    const holder = getAddress(String((job.args as unknown[])[0]));
    const units = movedToCustody(receipt, chain.idrx, holder, chain.custody);
    const amount = Number(units / UNITS);
    if (amount < 1) throw new Error("no transfer to custody in the receipt");
    try {
      await fundDirectLoan(db, {
        loanId,
        userId,
        amount,
        ...(rate === undefined ? {} : { aprBps: Number(rate) }),
        riskAccepted: true,
        nowMs: clock.nowMs(),
        fromChain: true,
      });
      // The share's proof is this transfer: the job gets its hash on confirm.
      await db
        .update(directContributions)
        .set({ chainJobKey: job.idempotencyKey })
        .where(
          and(
            eq(directContributions.loanId, loanId),
            eq(directContributions.lenderUserId, userId),
            isNull(directContributions.chainJobKey),
            isNull(directContributions.txHash),
            sql`${directContributions.createdAt} = now()`,
          ),
        );
    } catch (error) {
      if (!(error instanceof ApiError || error instanceof NotFound))
        throw error;
      // Filled or closed while the transfer was on its way: it goes back.
      await enqueue(db, {
        kind: "saldoProof",
        idempotencyKey: `saldo-fund-back:${job.id}`,
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        functionName: "transfer",
        args: [holder, units],
      });
    }
  };
}
