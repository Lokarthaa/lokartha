import { randomUUID } from "node:crypto";
import {
  addDays,
  buildSchedule,
  DAYS_PER_MONTH,
  DIRECT_RULES,
  type DirectScore,
  externalCheckOf,
  extractHistoryAsync,
  GRADE_APR_BPS,
  HISTORY_DAYS,
  type IdebReport,
  type InvoiceScore,
  LENDER_APR_BPS,
  LOAN_MONTHS,
  lateFee,
  lenderDue,
  type ProofVerifier,
  qrisMonths,
  rateCeiling,
  SEGMENT_PARAMS,
  scoreDirect,
  scoreInvoice,
  verifyInvoiceProof,
} from "@lokartha/shared";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import { type Address, getAddress, type Hex, isAddressEqual } from "viem";
import type { ApiConfig } from "../config";
import { decryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  blacklist,
  directBookEntries,
  directBookTokens,
  directContributions,
  directIdentities,
  directInstallments,
  directInvoices,
  directLoans,
  directWalletReservations,
  users,
  walletEntries,
} from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import {
  type BookHistory,
  bookHistory,
  bookLoanKey,
} from "../integrations/envio";
import { verifyBuilderInvoice } from "../integrations/reclaim";
import { audit } from "./audit";
import {
  type BookEvent,
  type DirectBookGateway,
  type DirectChain,
  mirrorCancelled,
  mirrorFunded,
  mirrorOpened,
  mirrorPlan,
  mirrorRepaid,
} from "./direct-chain";
import {
  lendersDueRupiah,
  monthsOf,
  quoteSchedule,
  type ScheduleItem,
} from "./direct-terms";
import { jevExtractorOf } from "./jev";
import {
  heldByMatches,
  type MandateMoney,
  priceAtListing,
  settleMatchOnShare,
  voidMatchesOf,
} from "./mandates";
import { timed } from "./timing";
import {
  credit,
  debit,
  lockWallet,
  MAX_TOPUP,
  MIN_TOPUP,
  settleWalletTopup,
  startTopup,
  walletBalance,
} from "./wallet";

const LIST_LIMIT = 50;
/** PRD §5.1: a request not filled within this many days is closed. */
export const FUNDING_DAYS = 7;
/** Which risk statement a lender agreed to. */
const RISK_VERSION = "v1";
/** The smallest share a lender may add, unless it completes the loan. */
export const MIN_CONTRIBUTION = 100_000;
/**
 * ASSUMPTION: an invoice takes money until this many days before it is due, so a
 * lender is never asked to fund something about to be paid.
 */
export const INVOICE_CLOSES_DAYS = 7;

type InvoiceRow = typeof directInvoices.$inferSelect;
/** One repayment taken from the borrower's saldo. */
type Repayment = { date: string; amount: number };
type LoanRow = typeof directLoans.$inferSelect;
type InstallmentRow = typeof directInstallments.$inferSelect;
type ContributionRow = typeof directContributions.$inferSelect;

export interface DirectLoanView {
  id: string;
  product: string;
  /** Null for a cash-flow loan, and before an invoice has been checked. */
  invoice: {
    buyerName: string;
    amount: number;
    dueDate: string;
    buyerPayments: number;
  } | null;
  status: string;
  businessName: string;
  purpose: string;
  /** What is lent, in whole Rupiah. */
  amount: number;
  /**
   * The yearly rate in basis points. Null for a cash-flow request until its
   * first lender names one; every later lender joins at it.
   */
  aprBps: number | null;
  /** What a lender may name while `aprBps` is null; null once the rate is set. */
  rateBounds: { min: number; max: number } | null;
  /**
   * While `aprBps` is null, the rate another lender's live wallet reservation
   * holds now (a lender who joins must name it); null otherwise. It says
   * nothing else about that lender.
   */
  heldAprBps: number | null;
  /** The term in whole 30-day months; null for an invoice and for older loans of another shape. */
  termMonths: number | null;
  /** The highest rate the borrower said they can pay; null on requests from before limits. */
  maxAprBps: number | null;
  tenorDays: number;
  /** Days between installments (30 for a monthly loan, the term for one payment). */
  everyDays: number;
  /**
   * Principal plus interest over the whole term. While `aprBps` is null it is
   * the most the borrower can owe: worked out at `rateBounds.max`. Null for a
   * closed request of an older shape (a weekly term) that has no schedule to quote.
   */
  totalDue: number | null;
  /**
   * What lenders get of that: the platform keeps 1,5 points of the rate. A
   * maximum too while `aprBps` is null; null where `totalDue` is.
   */
  lenderDue: number | null;
  /** Fee for paying late, still owed (0,1% a day, at most 5% of the loan). */
  lateFee: number;
  /** Last day lenders may fill a listed request; null otherwise. */
  fundingEndsAt: string | null;
  /** What is still owed; 0 until funded and once repaid. */
  outstanding: number;
  /** Average business income per month from the verified bank statement; null before. */
  monthlyIncome: number | null;
  requested: number;
  funded: number;
  grade: string | null;
  score: number | null;
  /** PRD §4.1 debt service coverage of the sized loan. */
  dscr: number | null;
  rejectReason: string | null;
  /** What the caller put in, and got back, if they lent to this loan. */
  myShare: number;
  received: number;
  /**
   * The part of `myShare` the caller put into DirectLoanBook from their own
   * wallet. Its returns stay in the book until they take them (`claimable`).
   */
  myWalletShare: number;
  /** What the caller's wallet already took out of the book (claims and refund). */
  walletTaken: number;
  /**
   * The borrower's other funded loans, as counts and sums only, so lenders can
   * weigh them. Nothing here says who the borrower is.
   */
  otherLoans: {
    running: number;
    runningAmount: number;
    defaulted: number;
    repaid: number;
  };
  daysLate: number;
  /**
   * The loan's mirror on DirectLoanBook, when it has one (DIRECT_ONCHAIN). It
   * names no user: the id is a hash of a random reference.
   */
  chain: {
    status: string;
    loanId: string | null;
    bookAddress: string | null;
    /** An invoice's share token contract (LokarthaCreditSFT); null for level 1. */
    tokenAddress: string | null;
  } | null;
  createdAt: string;
  installments: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
    paid: number;
    status: "due" | "paid";
  }>;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const daysBetween = (from: string, to: string): number =>
  Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000,
  );

/**
 * A cash-flow loan: equal monthly installments of the contract's annuity, due
 * every 30 days (at the highest rate it may get while it has none, to quote).
 * An invoice: everything on its due date.
 */
function scheduleOf(
  loan: Pick<
    LoanRow,
    | "product"
    | "principal"
    | "aprBps"
    | "maxAprBps"
    | "tenorDays"
    | "installmentDays"
  >,
  startDate: string,
  invoice?: Pick<InvoiceRow, "dueDate">,
): ScheduleItem[] {
  if (invoice) {
    if (loan.aprBps === null) throw new Error("an invoice loan has a rate");
    return buildSchedule({
      principal: loan.principal,
      aprBps: loan.aprBps,
      tenorDays: Math.max(0, daysBetween(startDate, invoice.dueDate)),
      repayment: "bullet",
      startDate,
    }).map(({ seq, dueDate, principal, interest }) => ({
      seq,
      dueDate,
      principal,
      interest,
    }));
  }
  return quoteSchedule(
    loan.principal,
    monthsOf(loan),
    startDate,
    loan.aprBps ?? rateCeiling(loan.maxAprBps),
  );
}

/**
 * What lenders are owed of a schedule. A monthly loan follows
 * `DirectLoanBook.lendersDue`; an invoice and older loans, the shared rule.
 */
function lenderDueOf(
  loan: Pick<
    LoanRow,
    "product" | "aprBps" | "maxAprBps" | "tenorDays" | "installmentDays"
  >,
  principal: number,
  interest: number,
): number {
  const aprBps = loan.aprBps ?? rateCeiling(loan.maxAprBps);
  return monthsOf(loan) === null
    ? lenderDue(principal, interest, aprBps)
    : lendersDueRupiah(principal, interest, aprBps);
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** Rows listed before listing was recorded count from their score. */
const listedSince = (
  loan: Pick<LoanRow, "listedAt" | "verifiedAt" | "createdAt">,
): Date => loan.listedAt ?? loan.verifiedAt ?? loan.createdAt;

/** A request still marked open whose funding window has run out: nobody may fund it any more. */
export const unfilled = (loan: LoanRow, nowMs: number): boolean =>
  loan.status === "open" &&
  daysBetween(isoDay(listedSince(loan).getTime()), isoDay(nowMs)) >
    FUNDING_DAYS;

/**
 * Gives every saldo lender their share back. Call it while holding the loan's
 * lock. A wallet share stays in DirectLoanBook: its lender takes it back with
 * `refund` from their own wallet once the book cancels the request too.
 */
async function refund(tx: Db, loanId: string): Promise<void> {
  await voidMatchesOf(tx, loanId);
  for (const row of await contributionsOf(tx, loanId)) {
    if (row.source === "wallet") continue;
    await lockWallet(tx, row.lenderUserId);
    await credit(tx, {
      userId: row.lenderUserId,
      kind: "refund",
      amount: row.amount,
      loanId,
    });
  }
}

/** Closes requests whose funding window ended, returning what they collected. */
async function expireUnfilled(
  db: Db,
  loans: LoanRow[],
  nowMs: number,
): Promise<void> {
  for (const loan of loans) {
    if (!unfilled(loan, nowMs)) continue;
    const closed = await db.transaction(async (tx) => {
      const current = await lock(tx, loan.id);
      if (!unfilled(current, nowMs)) return current;
      await refund(tx, current.id);
      const [row] = await tx
        .update(directLoans)
        .set({
          status: "cancelled",
          rejectReason: "UNFILLED",
          closedAt: new Date(nowMs),
        })
        .where(eq(directLoans.id, current.id))
        .returning();
      if (!row) throw new Error("direct loan update returned no row");
      await audit(tx, {
        actorUserId: null,
        action: "direct_loan.unfilled",
        objectType: "direct_loan",
        objectId: current.id,
      });
      return row;
    });
    Object.assign(loan, closed);
  }
}

/** A loan's repayments, oldest first, from the ledger. */
async function repaymentsOf(
  db: Db,
  loanIds: string[],
): Promise<Array<Repayment & { loanId: string | null }>> {
  const rows = await db
    .select({
      loanId: walletEntries.loanId,
      amount: walletEntries.amount,
      createdAt: walletEntries.createdAt,
    })
    .from(walletEntries)
    .where(
      and(
        eq(walletEntries.kind, "repay"),
        inArray(walletEntries.loanId, loanIds),
      ),
    )
    .orderBy(asc(walletEntries.createdAt), asc(walletEntries.id));
  return rows.map((row) => ({
    loanId: row.loanId,
    amount: -row.amount,
    date: isoDay(row.createdAt.getTime()),
  }));
}

const feeOf = (
  loan: Pick<LoanRow, "principal">,
  rows: InstallmentRow[],
  repayments: Repayment[],
  today: string,
) =>
  lateFee({
    principal: loan.principal,
    installments: rows.map((row) => ({
      dueDate: row.dueDate,
      amount: row.principal + row.interest,
    })),
    payments: repayments,
    today,
  });

/** Never includes who the borrower or lender is: other users read this. */
function view(
  loan: LoanRow,
  rows: InstallmentRow[],
  contributions: ContributionRow[],
  received: number,
  walletTaken: number,
  viewerId: string,
  today: string,
  invoice: InvoiceRow | undefined,
  repayments: Repayment[],
  others: Array<{ status: string; principal: number }>,
  heldAprBps: number | null,
): DirectLoanView {
  // A scored request waits for the borrower's yes, and an invoice then for its
  // buyer's, before lenders see it.
  const status =
    loan.status === "verifying" && loan.incomeClaimId !== null
      ? loan.acceptedAt === null
        ? "offered"
        : "confirming"
      : loan.status;
  const installments = rows.map((row) => ({
    seq: row.seq,
    dueDate: row.dueDate,
    principal: row.principal,
    interest: row.interest,
    paid: row.paid,
    status:
      row.paid >= row.principal + row.interest
        ? ("paid" as const)
        : ("due" as const),
  }));
  // Before funding there is no schedule yet: quote the one it would get today.
  const priced = rows.length > 0 ? rows : scheduleOf(loan, today, invoice);
  const totalDue = priced.reduce(
    (total, row) => total + row.principal + row.interest,
    0,
  );
  const interest = priced.reduce((total, row) => total + row.interest, 0);
  // An older request with a weekly term and no installments has nothing to quote.
  const unquotable =
    rows.length === 0 && loan.product === "cashflow" && monthsOf(loan) === null;
  const owedFee =
    loan.status === "active" || loan.status === "defaulted"
      ? feeOf(loan, rows, repayments, today).owed
      : 0;
  const outstanding = installments.reduce(
    (total, row) => total + row.principal + row.interest - row.paid,
    0,
  );
  const oldestDue = installments.find(
    (row) => row.paid < row.principal + row.interest,
  )?.dueDate;
  const daysLate =
    outstanding > 0 &&
    oldestDue !== undefined &&
    (loan.status === "active" || loan.status === "defaulted")
      ? Math.max(0, daysBetween(oldestDue, today))
      : 0;
  return {
    id: loan.id,
    product: loan.product,
    invoice: invoice
      ? {
          buyerName: invoice.buyerName,
          amount: invoice.amount,
          dueDate: invoice.dueDate,
          buyerPayments: invoice.buyerPayments,
        }
      : null,
    status,
    businessName: loan.businessName,
    purpose: loan.purpose,
    amount: loan.principal,
    aprBps: loan.aprBps,
    maxAprBps: loan.maxAprBps,
    rateBounds:
      loan.aprBps === null
        ? {
            min: LENDER_APR_BPS.min,
            max: rateCeiling(loan.maxAprBps),
          }
        : null,
    heldAprBps: loan.aprBps === null ? heldAprBps : null,
    termMonths: monthsOf(loan),
    // A listed invoice loses a day of term every day it waits for money.
    tenorDays:
      invoice && ["open", "offered", "confirming"].includes(status)
        ? Math.max(0, daysBetween(today, invoice.dueDate))
        : loan.tenorDays,
    everyDays: invoice ? Math.max(1, loan.tenorDays) : loan.installmentDays,
    totalDue: unquotable ? null : totalDue,
    lenderDue: unquotable
      ? null
      : lenderDueOf(loan, totalDue - interest, interest),
    lateFee: owedFee,
    fundingEndsAt:
      status === "open"
        ? isoDay(listedSince(loan).getTime() + FUNDING_DAYS * 86_400_000)
        : null,
    outstanding,
    monthlyIncome: loan.monthlyIncome,
    requested: loan.requested,
    funded: sum(contributions.map((row) => row.amount)),
    grade: loan.grade,
    score: loan.score,
    dscr: loan.dscrBps === null ? null : loan.dscrBps / 10_000,
    rejectReason: loan.rejectReason,
    myShare: sum(
      contributions
        .filter((row) => row.lenderUserId === viewerId)
        .map((row) => row.amount),
    ),
    received,
    myWalletShare: sum(
      contributions
        .filter(
          (row) => row.lenderUserId === viewerId && row.source === "wallet",
        )
        .map((row) => row.amount),
    ),
    walletTaken,
    otherLoans: {
      running: others.filter((row) => row.status === "active").length,
      runningAmount: sum(
        others
          .filter((row) => row.status === "active")
          .map((row) => row.principal),
      ),
      defaulted: others.filter((row) => row.status === "defaulted").length,
      repaid: others.filter((row) => row.status === "repaid").length,
    },
    daysLate,
    chain:
      loan.chainStatus === "none"
        ? null
        : {
            status: loan.chainStatus,
            loanId: loan.chainLoanId,
            bookAddress: loan.chainBook,
            tokenAddress: loan.chainToken,
          },
    createdAt: loan.createdAt.toISOString(),
    installments,
  };
}

/** Marks a loan in default once its oldest unpaid installment is over 90 days late (PRD §7.2). */
async function settleDefault(
  db: Db,
  loans: LoanRow[],
  rows: InstallmentRow[],
  today: string,
  nowMs: number,
): Promise<void> {
  for (const loan of loans) {
    if (loan.status !== "active") continue;
    const own = rows.filter((row) => row.loanId === loan.id);
    const oldest = own.find(
      (row) => row.paid < row.principal + row.interest,
    )?.dueDate;
    if (oldest === undefined) continue;
    if (daysBetween(oldest, today) <= 90) continue;
    await db
      .update(directLoans)
      .set({ status: "defaulted", defaultedAt: new Date(nowMs) })
      .where(
        and(eq(directLoans.id, loan.id), eq(directLoans.status, "active")),
      );
    loan.status = "defaulted";
    loan.defaultedAt = new Date(nowMs);
  }
}

async function views(
  db: Db,
  loans: LoanRow[],
  viewerId: string,
  nowMs: number,
): Promise<DirectLoanView[]> {
  if (loans.length === 0) return [];
  await expireUnfilled(db, loans, nowMs);
  const ids = loans.map((loan) => loan.id);
  const rows = await db
    .select()
    .from(directInstallments)
    .where(inArray(directInstallments.loanId, ids))
    .orderBy(asc(directInstallments.seq));
  const today = isoDay(nowMs);
  await settleDefault(db, loans, rows, today, nowMs);
  // What else each borrower has funded, for lenders to weigh.
  const borrowerIds = [...new Set(loans.map((loan) => loan.borrowerUserId))];
  // Independent reads go out together: the wait is the slowest, not the sum.
  const [contributions, invoices, returns, repayments, funded, book, held] =
    await Promise.all([
      db
        .select()
        .from(directContributions)
        .where(
          and(
            inArray(directContributions.loanId, ids),
            isNull(directContributions.reversedAt),
          ),
        ),
      db
        .select()
        .from(directInvoices)
        .where(inArray(directInvoices.loanId, ids)),
      db
        .select({ loanId: walletEntries.loanId, amount: walletEntries.amount })
        .from(walletEntries)
        .where(
          and(
            eq(walletEntries.userId, viewerId),
            eq(walletEntries.kind, "return"),
            inArray(walletEntries.loanId, ids),
          ),
        ),
      repaymentsOf(db, ids),
      db
        .select({
          id: directLoans.id,
          borrowerUserId: directLoans.borrowerUserId,
          status: directLoans.status,
          principal: directLoans.principal,
        })
        .from(directLoans)
        .where(
          and(
            inArray(directLoans.borrowerUserId, borrowerIds),
            inArray(directLoans.status, ["active", "defaulted", "repaid"]),
          ),
        ),
      // A wallet share's returns are owed in the book, not paid into the saldo.
      db
        .select({
          loanId: directBookEntries.loanId,
          kind: directBookEntries.kind,
          amount: directBookEntries.amount,
        })
        .from(directBookEntries)
        .where(
          and(
            eq(directBookEntries.lenderUserId, viewerId),
            inArray(directBookEntries.loanId, ids),
          ),
        ),
      // The rate another wallet lender's live reservation holds on a request.
      db
        .select({
          loanId: directWalletReservations.loanId,
          aprBps: directWalletReservations.aprBps,
        })
        .from(directWalletReservations)
        .where(
          and(
            inArray(directWalletReservations.loanId, ids),
            ne(directWalletReservations.lenderUserId, viewerId),
            isNull(directWalletReservations.consumedAt),
            isNotNull(directWalletReservations.aprBps),
            gt(directWalletReservations.expiresAt, new Date(nowMs)),
          ),
        )
        .orderBy(asc(directWalletReservations.createdAt)),
    ]);
  const bookOf = (loanId: string, kinds: string[]) =>
    sum(
      book
        .filter((row) => row.loanId === loanId && kinds.includes(row.kind))
        .map((row) => row.amount),
    );
  return loans.map((loan) =>
    view(
      loan,
      rows.filter((row) => row.loanId === loan.id),
      contributions.filter((row) => row.loanId === loan.id),
      sum(
        returns
          .filter((row) => row.loanId === loan.id)
          .map((row) => row.amount),
      ) + bookOf(loan.id, ["owed"]),
      bookOf(loan.id, ["claimed", "refunded"]),
      viewerId,
      today,
      invoices.find((row) => row.loanId === loan.id),
      repayments.filter((row) => row.loanId === loan.id),
      funded.filter(
        (row) =>
          row.borrowerUserId === loan.borrowerUserId && row.id !== loan.id,
      ),
      held.find((row) => row.loanId === loan.id)?.aprBps ?? null,
    ),
  );
}

/**
 * Active loans with an unpaid installment past its due date, for the late
 * reminders. `installmentId` is the oldest unpaid one; a day late counts from it.
 */
export async function lateLoans(db: Db, nowMs: number) {
  const loans = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.status, "active"));
  const seen = await views(
    db,
    loans,
    "00000000-0000-0000-0000-000000000000",
    nowMs,
  );
  const rows = loans.length
    ? await db
        .select()
        .from(directInstallments)
        .where(
          inArray(
            directInstallments.loanId,
            loans.map((loan) => loan.id),
          ),
        )
        .orderBy(asc(directInstallments.seq))
    : [];
  return seen.flatMap((view) => {
    const loan = loans.find((row) => row.id === view.id);
    const oldest = rows.find(
      (row) =>
        row.loanId === view.id && row.paid < row.principal + row.interest,
    );
    // Settling default may have changed the status while the views were built.
    if (!loan || !oldest || view.status !== "active" || view.daysLate < 1) {
      return [];
    }
    return [
      {
        borrowerUserId: loan.borrowerUserId,
        businessName: view.businessName,
        installmentId: oldest.id,
        daysLate: view.daysLate,
        outstanding: view.outstanding,
        lateFee: view.lateFee,
      },
    ];
  });
}

async function one(db: Db, loan: LoanRow, viewerId: string, nowMs: number) {
  const [result] = await views(db, [loan], viewerId, nowMs);
  if (!result) throw new Error("loan view is missing");
  return result;
}

/** The caller's own loans, everyone else's open requests, and what they funded. */
export async function directOverview(db: Db, userId: string, nowMs: number) {
  const list = (where: ReturnType<typeof and>) =>
    db
      .select()
      .from(directLoans)
      .where(where)
      .orderBy(desc(directLoans.createdAt), desc(directLoans.id))
      .limit(LIST_LIMIT);
  const [funded, mine, listed, filledRows] = await Promise.all([
    db
      .select({ loanId: directContributions.loanId })
      .from(directContributions)
      .where(
        and(
          eq(directContributions.lenderUserId, userId),
          isNull(directContributions.reversedAt),
        ),
      ),
    list(eq(directLoans.borrowerUserId, userId)),
    list(
      and(
        eq(directLoans.status, "open"),
        ne(directLoans.borrowerUserId, userId),
      ),
    ),
    // Fully funded by now: running or paid off. Lenders may look, not fund.
    list(
      and(
        inArray(directLoans.status, ["active", "repaid"]),
        ne(directLoans.borrowerUserId, userId),
      ),
    ),
  ]);
  const lending =
    funded.length > 0
      ? await list(
          inArray(
            directLoans.id,
            funded.map((row) => row.loanId),
          ),
        )
      : [];
  // One list after another: each may expire or default its own loans.
  const borrowing = await views(db, mine, userId, nowMs);
  const open = (await views(db, listed, userId, nowMs)).filter(
    (loan) =>
      loan.status === "open" &&
      (!loan.invoice || loan.tenorDays >= INVOICE_CLOSES_DAYS),
  );
  const filled = (await views(db, filledRows, userId, nowMs)).filter(
    (loan) => loan.status === "active" || loan.status === "repaid",
  );
  return {
    borrowing,
    open,
    filled,
    lending: await views(db, lending, userId, nowMs),
  };
}

export async function requestDirectLoan(
  db: Db,
  input: {
    userId: string;
    businessName: string;
    purpose: string;
    nowMs: number;
    /** SALDO_ONCHAIN: only a loan DirectLoanBook can hold is accepted. */
    onchainOnly?: boolean;
  } & (
    | {
        product?: "cashflow";
        amount: number;
        /** Whole months, one installment a month, from 3 to 36. */
        termMonths: number;
        /** The highest yearly rate the borrower can pay, in basis points. */
        maxAprBps?: number;
      }
    // The invoice, once checked, sets the amount and term.
    | { product: "invoice" }
  ),
): Promise<DirectLoanView> {
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  if (
    input.product !== "invoice" &&
    (!Number.isInteger(input.termMonths) ||
      input.termMonths < LOAN_MONTHS.min ||
      input.termMonths > LOAN_MONTHS.max)
  ) {
    throw new InvalidRequest();
  }
  if (input.onchainOnly && input.product !== "invoice") {
    const plan = mirrorPlan({
      product: "cashflow",
      principal: input.amount,
      tenorDays: input.termMonths * DAYS_PER_MONTH,
      installmentDays: DAYS_PER_MONTH,
    });
    if (!plan.ok) throw new ApiError(422, "LOAN_NOT_ONCHAIN_FIT");
  }
  try {
    const loan = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(directLoans)
        .values({
          borrowerUserId: input.userId,
          businessName: input.businessName,
          purpose: input.purpose,
          ...(input.product === "invoice"
            ? {
                product: "invoice",
                requested: 0,
                principal: 0,
                tenorDays: 0,
                // Priced by its grade once scored; the top rate until then.
                aprBps: GRADE_APR_BPS.C,
              }
            : {
                requested: input.amount,
                principal: input.amount,
                tenorDays: input.termMonths * DAYS_PER_MONTH,
                installmentDays: DAYS_PER_MONTH,
                // No rate yet: matching sets it when the borrower says yes,
                // or the first lender who funds it names one.
                aprBps: null,
                maxAprBps: input.maxAprBps ?? null,
              }),
          createdAt: new Date(input.nowMs),
        })
        .returning();
      if (!row) throw new Error("direct loan insert returned no row");
      await audit(tx, {
        actorUserId: input.userId,
        action: "direct_loan.requested",
        objectType: "direct_loan",
        objectId: row.id,
      });
      return row;
    });
    return one(db, loan, input.userId, input.nowMs);
  } catch (error) {
    if (isUniqueViolation(error, ["direct_loans_one_unfinished"])) {
      throw new ApiError(409, "LOAN_ALREADY_OPEN");
    }
    throw error;
  }
}

/** Locks the row, so funding, cancelling and paying cannot cross each other. */
async function lock(tx: Db, loanId: string): Promise<LoanRow> {
  const [loan] = await tx
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId))
    .for("update");
  if (!loan) throw new NotFound();
  return loan;
}

async function contributionsOf(
  tx: Db,
  loanId: string,
): Promise<ContributionRow[]> {
  // A share custody could not put into the book was given back: it no longer counts.
  return tx
    .select()
    .from(directContributions)
    .where(
      and(
        eq(directContributions.loanId, loanId),
        isNull(directContributions.reversedAt),
      ),
    )
    .orderBy(asc(directContributions.createdAt), asc(directContributions.id));
}

/** How long a wallet lender's room on a request is held while their wallet sends. */
export const RESERVATION_MS = 10 * 60_000;

/** Room wallet lenders other than `exceptUserId` hold on a request right now. */
async function reservedByOthers(
  tx: Db,
  loanId: string,
  nowMs: number,
  exceptUserId: string,
): Promise<number> {
  const rows = await tx
    .select({ amount: directWalletReservations.amount })
    .from(directWalletReservations)
    .where(
      and(
        eq(directWalletReservations.loanId, loanId),
        ne(directWalletReservations.lenderUserId, exceptUserId),
        isNull(directWalletReservations.consumedAt),
        gt(directWalletReservations.expiresAt, new Date(nowMs)),
      ),
    );
  // Room matching gave other lenders is theirs until they answer.
  return (
    sum(rows.map((row) => row.amount)) +
    (await heldByMatches(tx, loanId, exceptUserId))
  );
}

/** The rate another wallet lender's live reservation holds on a request, if any. */
export async function reservedRate(
  tx: Db,
  loanId: string,
  nowMs: number,
  exceptUserId: string,
): Promise<number | null> {
  const [row] = await tx
    .select({ aprBps: directWalletReservations.aprBps })
    .from(directWalletReservations)
    .where(
      and(
        eq(directWalletReservations.loanId, loanId),
        ne(directWalletReservations.lenderUserId, exceptUserId),
        isNull(directWalletReservations.consumedAt),
        isNotNull(directWalletReservations.aprBps),
        gt(directWalletReservations.expiresAt, new Date(nowMs)),
      ),
    )
    .orderBy(asc(directWalletReservations.createdAt))
    .limit(1);
  return row?.aprBps ?? null;
}

/**
 * The one rule for the rate of a funding. Call it holding the loan's lock.
 *
 * - A rate is agreed when the loan has one, or another lender's live wallet
 *   reservation holds one. The request must name exactly it: `409 RATE_MISMATCH`.
 * - Otherwise this lender names it: a whole number of 750 to 1200 bps a year,
 *   or `422 RATE_OUT_OF_RANGE`.
 * - An invoice is priced by its grade: it takes no rate (`400`) and answers null.
 *
 * Answers the rate the funding is at.
 */
export async function decideRate(
  tx: Db,
  loan: Pick<LoanRow, "id" | "product" | "aprBps" | "maxAprBps">,
  input: { aprBps?: number | undefined; nowMs: number; userId: string },
): Promise<number | null> {
  if (loan.product === "invoice") {
    if (input.aprBps !== undefined) throw new InvalidRequest();
    return null;
  }
  const agreed =
    loan.aprBps ?? (await reservedRate(tx, loan.id, input.nowMs, input.userId));
  if (agreed !== null) {
    if (input.aprBps !== agreed) throw new ApiError(409, "RATE_MISMATCH");
    return agreed;
  }
  const { aprBps } = input;
  if (
    aprBps === undefined ||
    !Number.isInteger(aprBps) ||
    aprBps < LENDER_APR_BPS.min ||
    aprBps > LENDER_APR_BPS.max ||
    // Never above what the borrower said they can pay.
    (loan.maxAprBps !== null && aprBps > loan.maxAprBps)
  ) {
    throw new ApiError(422, "RATE_OUT_OF_RANGE");
  }
  return aprBps;
}

/**
 * One lender adds their share. The loan starts once the whole principal is in:
 * the schedule is set and the borrower's wallet is credited.
 */
export async function fundDirectLoan(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    /**
     * The yearly rate in bps this share lends at: the first lender names it
     * (750 to 1200); every later one must name the loan's. Not for an invoice.
     */
    aprBps?: number | undefined;
    /** The lender has read that nothing guarantees the money comes back. */
    riskAccepted: boolean;
    nowMs: number;
    /** DIRECT_ONCHAIN: the mirror on DirectLoanBook (services/direct-chain.ts). */
    chain?: DirectChain | undefined;
    /** SALDO_ONCHAIN: the money already reached custody (services/saldo-fund.ts). */
    fromChain?: boolean;
  },
): Promise<DirectLoanView> {
  if (!input.riskAccepted) throw new ApiError(409, "CONSENT_REQUIRED");
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  // Closed first, outside the funding transaction, so the refunds are kept.
  const [candidate] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (candidate) await expireUnfilled(db, [candidate], input.nowMs);
  const funded = await db.transaction(async (tx) => {
    const loan = await lock(tx, input.loanId);
    if (loan.borrowerUserId === input.userId) {
      throw new ApiError(409, "OWN_LOAN");
    }
    if (loan.status !== "open") throw new ApiError(409, "LOAN_NOT_OPEN");
    const [invoice] = await tx
      .select()
      .from(directInvoices)
      .where(eq(directInvoices.loanId, loan.id));
    if (
      invoice &&
      daysBetween(isoDay(input.nowMs), invoice.dueDate) < INVOICE_CLOSES_DAYS
    ) {
      throw new ApiError(409, "LOAN_NOT_OPEN");
    }
    const rows = await contributionsOf(tx, loan.id);
    const already = sum(rows.map((row) => row.amount));
    // Room a wallet is about to fill on the book is not for sale here: custody
    // would be refused by the contract after the saldo was taken.
    const remaining =
      loan.principal -
      already -
      (await reservedByOthers(tx, loan.id, input.nowMs, input.userId));
    if (remaining <= 0 || input.amount > remaining) {
      throw new ApiError(409, "FUNDING_EXCEEDED");
    }
    if (input.amount < MIN_CONTRIBUTION && input.amount !== remaining) {
      throw new InvalidRequest();
    }
    // Before any money moves: a refused rate leaves the saldo as it was.
    const aprBps = await decideRate(tx, loan, input);
    await lockWallet(tx, input.userId);
    if (
      !input.fromChain &&
      (await walletBalance(tx, input.userId)) < input.amount
    ) {
      throw new ApiError(409, "INSUFFICIENT_BALANCE");
    }
    return addShare(tx, {
      loan,
      invoice,
      already,
      userId: input.userId,
      amount: input.amount,
      aprBps,
      wallet: null,
      nowMs: input.nowMs,
      chain: input.chain,
    });
  });
  return one(db, funded, input.userId, input.nowMs);
}

/**
 * Whether `userId` could fund `amount` of the loan now, saldo aside. Read
 * before USDC is swapped for it, so a swap is not spent on a loan that would
 * refuse the money; funding checks all of it again under the lock.
 */
export async function checkDirectFunding(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    /** The rate it would lend at, checked unless `checkRate` is false. */
    aprBps?: number | undefined;
    checkRate?: boolean;
    nowMs: number;
  },
): Promise<void> {
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan) throw new NotFound();
  if (loan.borrowerUserId === input.userId) {
    throw new ApiError(409, "OWN_LOAN");
  }
  if (loan.status !== "open" || unfilled(loan, input.nowMs)) {
    throw new ApiError(409, "LOAN_NOT_OPEN");
  }
  const rows = await contributionsOf(db, loan.id);
  const remaining =
    loan.principal -
    sum(rows.map((row) => row.amount)) -
    (await reservedByOthers(db, loan.id, input.nowMs, input.userId));
  if (remaining <= 0 || input.amount > remaining) {
    throw new ApiError(409, "FUNDING_EXCEEDED");
  }
  if (input.amount < MIN_CONTRIBUTION && input.amount !== remaining) {
    throw new InvalidRequest();
  }
  if (input.checkRate !== false) await decideRate(db, loan, input);
}

/**
 * Records one lender's share and, once the whole principal is in, starts the
 * loan: the schedule is set and the borrower's saldo is credited. Shared by
 * saldo funding and wallet funding (`fundDirectLoanFromWallet`), so a loan
 * starts the same way whichever share fills it. Call it holding the loan's lock.
 */
async function addShare(
  tx: Db,
  input: {
    loan: LoanRow;
    invoice: InvoiceRow | undefined;
    /** What the loan had collected before this share. */
    already: number;
    userId: string;
    amount: number;
    /**
     * The rate this share is at (`decideRate`, or the chain's for a wallet
     * share). It becomes the loan's rate when the loan has none yet.
     */
    aprBps: number | null;
    /** The verified wallet transaction, or null for a share from saldo. */
    wallet: {
      txHash: string;
      tokenId?: string | null;
      /** The wallet that funded it. */
      address?: string;
    } | null;
    nowMs: number;
    chain?: DirectChain | undefined;
  },
): Promise<LoanRow> {
  const { invoice, already } = input;
  let { loan } = input;
  // The first share fixes the rate, in the same transaction as the share.
  if (input.aprBps !== null && loan.aprBps === null) {
    const [rated] = await tx
      .update(directLoans)
      .set({ aprBps: input.aprBps })
      .where(eq(directLoans.id, loan.id))
      .returning();
    if (!rated) throw new Error("direct loan update returned no row");
    loan = rated;
  }
  const [share] = await tx
    .insert(directContributions)
    .values({
      loanId: loan.id,
      lenderUserId: input.userId,
      amount: input.amount,
      ...(input.wallet
        ? {
            source: "wallet",
            txHash: input.wallet.txHash,
            tokenId: input.wallet.tokenId ?? null,
            walletAddress: input.wallet.address ?? null,
          }
        : { source: "saldo" }),
    })
    .returning({ id: directContributions.id });
  if (!share) throw new Error("contribution insert returned no row");
  await settleMatchOnShare(tx, {
    loanId: loan.id,
    lenderUserId: input.userId,
    amount: input.amount,
    at: new Date(input.nowMs),
  });
  if (!input.wallet) {
    await debit(tx, {
      userId: input.userId,
      kind: "fund",
      amount: input.amount,
      loanId: loan.id,
    });
  }
  await audit(tx, {
    actorUserId: input.userId,
    action: "direct_loan.funded",
    objectType: "direct_loan",
    objectId: loan.id,
    meta: {
      riskAccepted: true,
      riskVersion: RISK_VERSION,
      source: input.wallet ? "wallet" : "saldo",
    },
  });
  // On-chain mirror: custody funds a saldo share (queued only; it can never
  // fail this funding). A wallet share is already in the book.
  if (!input.wallet) {
    const jobKey = await mirrorFunded(tx, input.chain, {
      loanId: loan.id,
      shareId: share.id,
      amount: input.amount,
      fundedBefore: already,
    });
    // Ties the share to custody's job, so a refused job gives it back.
    if (jobKey) {
      await tx
        .update(directContributions)
        .set({ chainJobKey: jobKey })
        .where(eq(directContributions.id, share.id));
    }
  }
  // Wallet shares the chain accepted may overshoot after drift: `>=`.
  if (loan.status !== "open" || already + input.amount < loan.principal) {
    return loan;
  }
  const [active] = await tx
    .update(directLoans)
    .set({
      status: "active",
      fundedAt: new Date(input.nowMs),
      ...(invoice
        ? {
            tenorDays: daysBetween(isoDay(input.nowMs), invoice.dueDate),
          }
        : {}),
    })
    .where(eq(directLoans.id, loan.id))
    .returning();
  if (!active) throw new Error("direct loan update returned no row");
  await tx.insert(directInstallments).values(
    scheduleOf(active, isoDay(input.nowMs), invoice).map((item) => ({
      loanId: active.id,
      seq: item.seq,
      dueDate: item.dueDate,
      principal: item.principal,
      interest: item.interest,
    })),
  );
  await credit(tx, {
    userId: active.borrowerUserId,
    kind: "disburse",
    amount: active.principal,
    loanId: active.id,
  });
  return active;
}

/** Gives every lender their money back, and closes the request. */
export async function cancelDirectLoan(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    nowMs: number;
    chain?: DirectChain | undefined;
  },
): Promise<DirectLoanView> {
  const cancelled = await db.transaction(async (tx) => {
    const loan = await lock(tx, input.loanId);
    if (loan.borrowerUserId !== input.userId) throw new NotFound();
    if (loan.status !== "open" && loan.status !== "verifying") {
      throw new ApiError(409, "LOAN_NOT_OPEN");
    }
    await refund(tx, loan.id);
    const [row] = await tx
      .update(directLoans)
      .set({ status: "cancelled", closedAt: new Date(input.nowMs) })
      .where(eq(directLoans.id, loan.id))
      .returning();
    if (!row) throw new Error("direct loan update returned no row");
    await audit(tx, {
      actorUserId: input.userId,
      action: "direct_loan.cancelled",
      objectType: "direct_loan",
      objectId: loan.id,
    });
    // On-chain mirror: queued only; it can never fail this cancel.
    await mirrorCancelled(tx, input.chain, loan.id);
    return row;
  });
  return one(db, cancelled, input.userId, input.nowMs);
}

/**
 * The borrower's yes to the offer (amount, rate and term as scored). Only then
 * is the request shown to lenders.
 */
export async function acceptDirectOffer(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    nowMs: number;
    chain?: DirectChain | undefined;
    /** How lenders' money is read, to set the clearing rate; the scored rate stays when left out. */
    money?: MandateMoney | undefined;
  },
): Promise<DirectLoanView> {
  const accepted = await db.transaction(async (tx) => {
    const loan = await lock(tx, input.loanId);
    if (loan.borrowerUserId !== input.userId) throw new NotFound();
    if (
      loan.status !== "verifying" ||
      loan.incomeClaimId === null ||
      loan.acceptedAt !== null
    ) {
      throw new ApiError(409, "LOAN_NOT_OPEN");
    }
    const [invoice] = await tx
      .select()
      .from(directInvoices)
      .where(eq(directInvoices.loanId, loan.id));
    if (
      invoice &&
      daysBetween(isoDay(input.nowMs), invoice.dueDate) < INVOICE_CLOSES_DAYS
    ) {
      throw new ApiError(409, "LOAN_NOT_OPEN");
    }
    // One rate for the whole request, set before any money moves: the
    // clearing rate of the mandates that fit, within the borrower's limit.
    const aprBps =
      !invoice && input.money
        ? await priceAtListing(tx, input.money, loan, MIN_CONTRIBUTION)
        : loan.aprBps;
    const [row] = await tx
      .update(directLoans)
      // An invoice is listed only after its buyer confirms it.
      .set({
        aprBps,
        acceptedAt: new Date(input.nowMs),
        ...(invoice ? {} : { status: "open", listedAt: new Date(input.nowMs) }),
      })
      .where(eq(directLoans.id, loan.id))
      .returning();
    if (!row) throw new Error("direct loan update returned no row");
    await audit(tx, {
      actorUserId: input.userId,
      action: "direct_loan.offer_accepted",
      objectType: "direct_loan",
      objectId: loan.id,
      meta: {
        grade: loan.grade,
        aprBps,
        maxAprBps: loan.maxAprBps,
        tenorDays: loan.tenorDays,
        rulesVersion: loan.rulesVersion,
      },
    });
    // On-chain mirror: attest and queue `create`; it can never fail this yes.
    if (row.status === "open" && input.chain) {
      await mirrorOpened(tx, input.chain, row, input.nowMs);
      return lock(tx, row.id);
    }
    return row;
  });
  return one(db, accepted, input.userId, input.nowMs);
}

/** Records that the borrower agreed to have this data read for one request. */
export async function recordDataConsent(
  db: Db,
  input: { loanId: string; userId: string; sources: string[] },
): Promise<void> {
  // Only the owner can give it.
  await directBinding(db, input);
  await audit(db, {
    actorUserId: input.userId,
    action: "direct_loan.data_consented",
    objectType: "direct_loan",
    objectId: input.loanId,
    meta: { sources: input.sources, statementMonths: DIRECT_RULES.months },
  });
}

/** Splits `amount` by share, in whole Rupiah, so the parts add up exactly. */
export function splitByShare<
  T extends { lenderUserId: string; amount: number },
>(amount: number, shares: readonly T[]): T[] {
  const total = sum(shares.map((row) => row.amount));
  if (total <= 0 || amount <= 0) return [];
  const parts = shares.map((row, index) => {
    const exact = (amount * row.amount) / total;
    return {
      lenderUserId: row.lenderUserId,
      index,
      part: Math.floor(exact),
      fraction: exact - Math.floor(exact),
    };
  });
  let left = amount - sum(parts.map((row) => row.part));
  const order = [...parts].sort(
    (a, b) =>
      b.fraction - a.fraction ||
      a.lenderUserId.localeCompare(b.lenderUserId) ||
      a.index - b.index,
  );
  for (const row of order) {
    if (left <= 0) break;
    row.part += 1;
    left -= 1;
  }
  return parts
    .filter((row) => row.part > 0)
    .map((row) => ({ ...(shares[row.index] as T), amount: row.part }));
}

/**
 * Shares the lenders' part of a payment out by share. A saldo share is paid
 * into the lender's saldo. A wallet share's scheduled part is only noted as
 * owed: custody repays the book (stage 1) and the lender claims it from there
 * with their wallet. The late fee never reaches the book, so every lender's
 * part of it goes to their saldo.
 */
async function shareOut(
  tx: Db,
  loanId: string,
  parts: { fee: number; scheduled: number },
): Promise<void> {
  const shares = await contributionsOf(tx, loanId);
  const pay = async (lenderUserId: string, amount: number) => {
    await lockWallet(tx, lenderUserId);
    await credit(tx, { userId: lenderUserId, kind: "return", amount, loanId });
  };
  if (shares.every((row) => row.source === "saldo")) {
    // One split, exactly as before wallet shares existed.
    for (const share of splitByShare(parts.fee + parts.scheduled, shares)) {
      await pay(share.lenderUserId, share.amount);
    }
    return;
  }
  for (const share of splitByShare(parts.fee, shares)) {
    await pay(share.lenderUserId, share.amount);
  }
  for (const share of splitByShare(parts.scheduled, shares)) {
    if (share.source === "wallet") {
      await tx.insert(directBookEntries).values({
        loanId,
        lenderUserId: share.lenderUserId,
        kind: "owed",
        amount: share.amount,
      });
    } else {
      await pay(share.lenderUserId, share.amount);
    }
  }
}

/** Takes a payment from the borrower's saldo and shares it out to the lenders. */
export async function payDirectLoan(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    nowMs: number;
    chain?: DirectChain | undefined;
  },
): Promise<DirectLoanView> {
  const paid = await db.transaction(async (tx) => {
    const loan = await lock(tx, input.loanId);
    if (loan.borrowerUserId !== input.userId) throw new NotFound();
    return (await applyPayment(tx, loan, { ...input, fromChain: false })).loan;
  });
  return one(db, paid, input.userId, input.nowMs);
}

/** What a payment made now would take: the schedule left, and the late fee owed. */
export async function owedNow(
  db: Db,
  input: { loanId: string; userId: string; nowMs: number },
): Promise<{ scheduled: number; fee: number }> {
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan || loan.borrowerUserId !== input.userId) throw new NotFound();
  if (loan.status !== "active" && loan.status !== "defaulted") {
    throw new ApiError(409, "LOAN_NOT_ACTIVE");
  }
  const rows = await db
    .select()
    .from(directInstallments)
    .where(eq(directInstallments.loanId, loan.id));
  const fee = feeOf(
    loan,
    rows,
    await repaymentsOf(db, [loan.id]),
    isoDay(input.nowMs),
  );
  const scheduled = sum(
    rows.map((row) => Math.max(0, row.principal + row.interest - row.paid)),
  );
  return { scheduled, fee: fee.owed };
}

/**
 * Applies a payment of up to `amount` to a locked loan: the late fee first,
 * then the oldest installments, shared out to the lenders and mirrored on
 * the book. From the saldo ledger, or (`fromChain`) from money the borrower's
 * saldo wallet already sent to custody. Answers the loan and what it took.
 */
export async function applyPayment(
  tx: Db,
  loan: LoanRow,
  input: {
    userId: string;
    amount: number;
    nowMs: number;
    chain?:
      | Pick<
          DirectChain,
          "book" | "invoiceBook" | "idrx" | "custody" | "saldoOnchain"
        >
      | undefined;
    fromChain: boolean;
  },
): Promise<{ loan: LoanRow; take: number }> {
  if (loan.status !== "active" && loan.status !== "defaulted") {
    throw new ApiError(409, "LOAN_NOT_ACTIVE");
  }
  const rows = await tx
    .select()
    .from(directInstallments)
    .where(eq(directInstallments.loanId, loan.id))
    .orderBy(asc(directInstallments.seq));
  const today = isoDay(input.nowMs);
  const fee = feeOf(loan, rows, await repaymentsOf(tx, [loan.id]), today);
  const scheduled = sum(
    rows.map((row) => Math.max(0, row.principal + row.interest - row.paid)),
  );
  const take = Math.min(input.amount, scheduled + fee.owed);
  if (take <= 0) throw new ApiError(409, "LOAN_NOT_ACTIVE");
  // The late fee is settled first, then the oldest installments.
  const toFee = Math.min(take, fee.owed);
  const toSchedule = take - toFee;
  await lockWallet(tx, input.userId);
  if (!input.fromChain && (await walletBalance(tx, input.userId)) < take) {
    throw new ApiError(409, "INSUFFICIENT_BALANCE");
  }
  const returned = await tx
    .select({ amount: walletEntries.amount })
    .from(walletEntries)
    .where(
      and(eq(walletEntries.kind, "return"), eq(walletEntries.loanId, loan.id)),
    );
  // Wallet shares' returns are owed in the book instead.
  const owed = await tx
    .select({ amount: directBookEntries.amount })
    .from(directBookEntries)
    .where(
      and(
        eq(directBookEntries.kind, "owed"),
        eq(directBookEntries.loanId, loan.id),
      ),
    );
  // Lenders are paid before the platform (PRD v3 §5.3); late fees are theirs.
  const interest = sum(rows.map((row) => row.interest));
  const stillTheirs =
    lenderDueOf(loan, loan.principal, interest) -
    (sum(returned.map((row) => row.amount)) +
      sum(owed.map((row) => row.amount)) -
      fee.paid);
  const toLenders = toFee + Math.min(toSchedule, Math.max(0, stillTheirs));
  await debit(tx, {
    userId: input.userId,
    kind: "repay",
    amount: take,
    loanId: loan.id,
    at: new Date(input.nowMs),
  });
  await shareOut(tx, loan.id, {
    fee: toFee,
    scheduled: toLenders - toFee,
  });

  const paidBefore = sum(rows.map((row) => row.paid));
  let left = toSchedule;
  let remaining = fee.owed - toFee;
  for (const row of rows) {
    const due = row.principal + row.interest - row.paid;
    const part = Math.min(left, Math.max(0, due));
    if (part > 0) {
      await tx
        .update(directInstallments)
        .set({ paid: row.paid + part })
        .where(eq(directInstallments.id, row.id));
      left -= part;
    }
    remaining += Math.max(0, due - part);
  }

  await audit(tx, {
    actorUserId: input.userId,
    action: "direct_loan.paid",
    objectType: "direct_loan",
    objectId: loan.id,
    meta: { repaid: remaining === 0 },
  });
  // On-chain mirror: only the scheduled part; it can never fail this payment.
  await mirrorRepaid(tx, input.chain, {
    loanId: loan.id,
    toSchedule: toSchedule - left,
    paidBefore,
    closed: remaining === 0,
  });
  if (remaining > 0) return { loan, take };
  const [row] = await tx
    .update(directLoans)
    .set({ status: "repaid", closedAt: new Date(input.nowMs) })
    .where(eq(directLoans.id, loan.id))
    .returning();
  if (!row) throw new Error("direct loan update returned no row");
  return { loan: row, take };
}

// ---------------------------------------------------------------- wallet lenders (stage 2)

/** MockIDRX units per Rupiah (2 decimals). */
const UNITS = 100n;
/** Where a wallet share can be put in: the request is on DirectLoanBook. */
const ON_BOOK = ["open", "active", "cancelled"] as const;

export async function boundWalletOf(db: Db, userId: string): Promise<Address> {
  const [row] = await db
    .select({ walletAddress: users.walletAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.walletAddress) throw new ApiError(409, "WALLET_NOT_BOUND");
  return getAddress(row.walletAddress);
}

/**
 * Which of the lender's wallets funds a book share: the one they connected
 * ("own"), or their Lokartha saldo wallet ("saldo", SALDO_ONCHAIN).
 */
export type FundingWallet = "own" | "saldo";

export async function fundingWalletOf(
  db: Db,
  userId: string,
  via: FundingWallet = "own",
): Promise<Address> {
  if (via === "own") return boundWalletOf(db, userId);
  const [row] = await db
    .select({ saldoAddress: users.saldoAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.saldoAddress) throw new ApiError(409, "SALDO_WALLET_NOT_BOUND");
  return getAddress(row.saldoAddress);
}

/** Every wallet of the user that can hold a book share. */
async function walletsOf(db: Db, userId: string): Promise<Address[]> {
  const [row] = await db
    .select({
      walletAddress: users.walletAddress,
      saldoAddress: users.saldoAddress,
    })
    .from(users)
    .where(eq(users.id, userId));
  const found = [row?.walletAddress, row?.saldoAddress].flatMap((value) =>
    value ? [getAddress(value)] : [],
  );
  if (found.length === 0) throw new ApiError(409, "WALLET_NOT_BOUND");
  return found;
}

/**
 * The verified book event of `txHash` for this loan and wallet. Throws when
 * the transaction is unknown or pending, reverted, sent elsewhere, about
 * another loan, or made by another wallet.
 */
async function walletEvent(
  book: DirectBookGateway,
  loan: Pick<LoanRow, "chainBook" | "chainLoanId">,
  input: {
    txHash: Hex;
    /** The caller's wallets: the event must name one of them. */
    wallets: readonly Address[];
    eventName: "Funded" | "Claimed" | "Refunded";
    /**
     * An invoice's share tokens: InvoiceBook's `Claimed` names only the
     * token, so it belongs to the loan when its token does.
     */
    tokens?: ReadonlySet<string>;
  },
): Promise<{ event: BookEvent; events: BookEvent[] }> {
  const bookAddress = loan.chainBook;
  const chainLoanId = loan.chainLoanId;
  if (!bookAddress || !chainLoanId) {
    throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
  }
  const receipt = await book.receipt(input.txHash);
  if (!receipt) throw new ApiError(409, "NO_MATCHING_ONCHAIN_EVENT");
  if (!receipt.success) throw new ApiError(409, "TX_REVERTED");
  if (!receipt.to || !isAddressEqual(receipt.to, bookAddress as Address)) {
    throw new ApiError(409, "NO_MATCHING_ONCHAIN_EVENT");
  }
  const events = receipt.events.filter(
    (event) =>
      isAddressEqual(event.address, bookAddress as Address) &&
      (event.id !== null
        ? event.id.toLowerCase() === chainLoanId.toLowerCase()
        : event.tokenId !== null &&
          (input.tokens?.has(event.tokenId.toString()) ?? false)),
  );
  const named = events.filter((event) => event.eventName === input.eventName);
  if (named.length === 0) throw new ApiError(409, "NO_MATCHING_ONCHAIN_EVENT");
  const event = named.find(
    (row) =>
      row.lender !== null &&
      input.wallets.some((wallet) =>
        isAddressEqual(row.lender as Address, wallet),
      ),
  );
  if (!event) throw new ApiError(403, "TX_NOT_YOURS");
  return { event, events };
}

/** A loan with a hash-keyed row the caller already recorded: its view, else null. */
async function alreadyRecorded(
  db: Db,
  rows: Array<{ lenderUserId: string; loanId: string }>,
  input: { loanId: string; userId: string; nowMs: number },
): Promise<DirectLoanView | null> {
  const [earlier] = rows;
  if (!earlier) return null;
  if (earlier.lenderUserId !== input.userId) {
    throw new ApiError(403, "TX_NOT_YOURS");
  }
  if (earlier.loanId !== input.loanId) {
    throw new ApiError(409, "NO_MATCHING_ONCHAIN_EVENT");
  }
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan) throw new NotFound();
  return one(db, loan, input.userId, input.nowMs);
}

/**
 * The yearly rate the book holds for a cash-flow loan, for a share it just
 * took: from the `RateSet` in the receipt when this share was the first, else
 * from the book. Null for an invoice. A cash-flow loan with no rate of its own
 * needs it, so a book that cannot answer fails the call; one that already has
 * a rate only has it checked, when the book answers.
 */
async function chainRateOf(
  book: DirectBookGateway,
  loan: Pick<LoanRow, "product" | "aprBps" | "chainBook" | "chainLoanId">,
  events: BookEvent[],
): Promise<number | null> {
  if (loan.product === "invoice") return null;
  const set = events.find((event) => event.eventName === "RateSet");
  if (set?.aprBps) return set.aprBps;
  try {
    const onChain = await book.loanOf(
      loan.chainBook as Address,
      loan.chainLoanId as Hex,
    );
    if (onChain.aprBps > 0) return onChain.aprBps;
  } catch (error) {
    if (loan.aprBps === null) throw error;
    return null;
  }
  if (loan.aprBps === null) throw new ApiError(409, "CHAIN_STATE_MISMATCH");
  return null;
}

/**
 * Records a share the lender put into DirectLoanBook from their own wallet
 * (`approve` then `fund`, sent by them). Nothing comes out of their saldo.
 * Only a verified receipt counts: a successful call to this loan's book with
 * a `Funded` event for this loan whose lender is the caller's bound wallet.
 * Repeating a hash changes nothing.
 *
 * The amount is the chain's. Where it breaks the database's own rules (more
 * than is left, below the minimum, a request the database already closed),
 * the share is still recorded, because the money really is in the book, and
 * `chain_error` says "drift" for someone to look at.
 */
export async function fundDirectLoanFromWallet(
  db: Db,
  book: DirectBookGateway,
  input: {
    loanId: string;
    userId: string;
    txHash: Hex;
    riskAccepted: boolean;
    nowMs: number;
  },
): Promise<DirectLoanView> {
  if (!input.riskAccepted) throw new ApiError(409, "CONSENT_REQUIRED");
  const txHash = input.txHash.toLowerCase() as Hex;
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  const [candidate] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!candidate) throw new NotFound();
  if (candidate.borrowerUserId === input.userId) {
    throw new ApiError(409, "OWN_LOAN");
  }
  const wallets = await walletsOf(db, input.userId);
  const repeat = await alreadyRecorded(
    db,
    await db
      .select({
        lenderUserId: directContributions.lenderUserId,
        loanId: directContributions.loanId,
      })
      .from(directContributions)
      .where(eq(directContributions.txHash, txHash)),
    input,
  );
  if (repeat) return repeat;
  if (
    !candidate.chainLoanId ||
    !(ON_BOOK as readonly string[]).includes(candidate.chainStatus)
  ) {
    throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
  }
  const { event, events } = await walletEvent(book, candidate, {
    txHash,
    wallets,
    eventName: "Funded",
  });
  const amount = Number(event.amount / UNITS);
  if (amount < 1) throw new ApiError(409, "NO_MATCHING_ONCHAIN_EVENT");
  const filled = events.some((row) => row.eventName === "Activated");
  const chainRate = await chainRateOf(book, candidate, events);
  // Closed first, outside the funding transaction, so the refunds are kept.
  await expireUnfilled(db, [candidate], input.nowMs);
  try {
    const funded = await db.transaction(async (tx) => {
      const loan = await lock(tx, input.loanId);
      const [invoice] = await tx
        .select()
        .from(directInvoices)
        .where(eq(directInvoices.loanId, loan.id));
      const already = sum(
        (await contributionsOf(tx, loan.id)).map((row) => row.amount),
      );
      const remaining =
        loan.principal -
        already -
        (await reservedByOthers(tx, loan.id, input.nowMs, input.userId));
      // The caller's own room is used up by this share.
      await tx
        .update(directWalletReservations)
        .set({ consumedAt: new Date(input.nowMs) })
        .where(
          and(
            eq(directWalletReservations.loanId, loan.id),
            eq(directWalletReservations.lenderUserId, input.userId),
            isNull(directWalletReservations.consumedAt),
          ),
        );
      const drift: string[] = [];
      if (event.amount % UNITS !== 0n) drift.push("amount not whole Rupiah");
      if (loan.status !== "open") drift.push(`share on a ${loan.status} loan`);
      else if (amount > remaining) drift.push("share above what was left");
      else if (amount < MIN_CONTRIBUTION && amount !== remaining) {
        drift.push("share below the minimum");
      }
      // The other way round (full here, not yet on chain) is normal while
      // custody's own `fund` is still queued; reconcile judges it later.
      const full = loan.status === "open" && already + amount >= loan.principal;
      if (filled && !full) drift.push("filled on chain only");
      // The chain is the truth for the rate: it fixes a loan that has none. A
      // loan with another rate, with a note, takes the book's if it is still
      // collecting (so nobody is asked for a rate the book refuses); once it
      // has started its schedule stays, and the note is all there is.
      let current = loan;
      if (
        chainRate !== null &&
        loan.aprBps !== null &&
        loan.aprBps !== chainRate
      ) {
        drift.push(
          `rate ${loan.aprBps} in the database, ${chainRate} on chain`,
        );
        if (loan.status === "open") {
          const [rated] = await tx
            .update(directLoans)
            .set({ aprBps: chainRate })
            .where(eq(directLoans.id, loan.id))
            .returning();
          if (!rated) throw new Error("direct loan update returned no row");
          current = rated;
        }
      }
      const row = await addShare(tx, {
        loan: current,
        invoice,
        already,
        userId: input.userId,
        amount,
        aprBps: current.aprBps === null ? chainRate : null,
        wallet: {
          txHash,
          tokenId: event.tokenId === null ? null : event.tokenId.toString(),
          address: getAddress(event.lender as Address),
        },
        nowMs: input.nowMs,
      });
      // An invoice share is a token the wallet holds (stage 3).
      if (event.tokenId !== null) {
        await tx
          .insert(directBookTokens)
          .values({
            loanId: loan.id,
            tokenId: event.tokenId.toString(),
            holder: "wallet",
            lenderUserId: input.userId,
            units: event.amount.toString(),
            txHash,
          })
          .onConflictDoNothing({ target: directBookTokens.tokenId });
      }
      if (filled || drift.length > 0) {
        await tx
          .update(directLoans)
          .set({
            ...(filled ? { chainStatus: "active" as const } : {}),
            ...(drift.length > 0
              ? { chainError: `drift: ${drift.join(", ")}`.slice(0, 200) }
              : {}),
          })
          .where(eq(directLoans.id, loan.id));
      }
      return lock(tx, row.id);
    });
    return one(db, funded, input.userId, input.nowMs);
  } catch (error) {
    // The same hash sent twice at once: the first one recorded it.
    if (isUniqueViolation(error, ["direct_contributions_tx_hash_unique"])) {
      const again = await alreadyRecorded(
        db,
        await db
          .select({
            lenderUserId: directContributions.lenderUserId,
            loanId: directContributions.loanId,
          })
          .from(directContributions)
          .where(eq(directContributions.txHash, txHash)),
        input,
      );
      if (again) return again;
    }
    throw error;
  }
}

/**
 * Holds room on a request on the book for the caller's wallet for
 * `RESERVATION_MS`, before it sends `fund`. While held, nobody else can take
 * it: neither another wallet nor a saldo share (custody's `fund` would be
 * refused by the contract after the saldo was taken). A new reservation
 * replaces the caller's earlier one; `fund-wallet` uses it up.
 */
export async function reserveWalletFunding(
  db: Db,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    /** The rate the wallet will fund at: see `decideRate`. */
    aprBps?: number | undefined;
    nowMs: number;
    via?: FundingWallet;
  },
): Promise<{
  id: string;
  amount: number;
  /** The rate to fund at; null for an invoice. */
  aprBps: number | null;
  expiresAt: string;
}> {
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") {
    throw new ApiError(409, "EKYC_REQUIRED");
  }
  const [candidate] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!candidate) throw new NotFound();
  if (candidate.borrowerUserId === input.userId) {
    throw new ApiError(409, "OWN_LOAN");
  }
  await fundingWalletOf(db, input.userId, input.via);
  await expireUnfilled(db, [candidate], input.nowMs);
  return db.transaction(async (tx) => {
    const loan = await lock(tx, input.loanId);
    if (loan.status !== "open") throw new ApiError(409, "LOAN_NOT_OPEN");
    if (!loan.chainLoanId || loan.chainStatus !== "open") {
      throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
    }
    const already = sum(
      (await contributionsOf(tx, loan.id)).map((row) => row.amount),
    );
    const remaining =
      loan.principal -
      already -
      (await reservedByOthers(tx, loan.id, input.nowMs, input.userId));
    if (remaining <= 0 || input.amount > remaining) {
      throw new ApiError(409, "FUNDING_EXCEEDED");
    }
    if (input.amount < MIN_CONTRIBUTION && input.amount !== remaining) {
      throw new InvalidRequest();
    }
    // Held for the wallet only: it does not set the loan's rate, a share does.
    const aprBps = await decideRate(tx, loan, input);
    // One reservation per lender and request: a new one replaces the old.
    await tx
      .update(directWalletReservations)
      .set({ consumedAt: new Date(input.nowMs) })
      .where(
        and(
          eq(directWalletReservations.loanId, loan.id),
          eq(directWalletReservations.lenderUserId, input.userId),
          isNull(directWalletReservations.consumedAt),
        ),
      );
    const [row] = await tx
      .insert(directWalletReservations)
      .values({
        loanId: loan.id,
        lenderUserId: input.userId,
        amount: input.amount,
        aprBps,
        expiresAt: new Date(input.nowMs + RESERVATION_MS),
      })
      .returning();
    if (!row) throw new Error("reservation insert returned no row");
    return {
      id: row.id,
      amount: row.amount,
      aprBps: row.aprBps,
      expiresAt: row.expiresAt.toISOString(),
    };
  });
}

/**
 * Records a `claim` (returns) or `refund` (a cancelled request) the lender's
 * own wallet made on DirectLoanBook, so the app can say it was taken. Only
 * informative: the money moved on chain. Repeating a hash changes nothing.
 */
export async function recordWalletTake(
  db: Db,
  book: DirectBookGateway,
  input: {
    loanId: string;
    userId: string;
    txHash: Hex;
    kind: "claimed" | "refunded";
    nowMs: number;
  },
): Promise<DirectLoanView> {
  const txHash = input.txHash.toLowerCase() as Hex;
  const wallets = await walletsOf(db, input.userId);
  const repeat = await alreadyRecorded(
    db,
    await db
      .select({
        lenderUserId: directBookEntries.lenderUserId,
        loanId: directBookEntries.loanId,
      })
      .from(directBookEntries)
      .where(eq(directBookEntries.txHash, txHash)),
    input,
  );
  if (repeat) return repeat;
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan) throw new NotFound();
  const invoice = loan.product === "invoice";
  // An invoice token may have been bought from its funder: holding it is
  // enough (checked against the event below). A cash-flow share is the
  // funder's own.
  if (!invoice) {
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
  }
  const { event } = await walletEvent(book, loan, {
    txHash,
    wallets,
    eventName: input.kind === "claimed" ? "Claimed" : "Refunded",
    tokens: invoice ? await loanTokens(db, loan.id) : undefined,
  });
  try {
    await db.insert(directBookEntries).values({
      loanId: loan.id,
      lenderUserId: input.userId,
      kind: input.kind,
      amount: Number(event.amount / UNITS),
      units: event.amount.toString(),
      txHash,
      tokenId: event.tokenId === null ? null : event.tokenId.toString(),
    });
  } catch (error) {
    if (!isUniqueViolation(error, ["direct_book_entries_tx_hash_unique"])) {
      throw error;
    }
  }
  return one(db, loan, input.userId, input.nowMs);
}

/**
 * The public record of a loan as the Envio indexer saw it on the book: its
 * state and every event in order. Empty (`available: false`) when the loan is
 * not on the book, no indexer is set, or the indexer does not answer in time.
 */
export async function directPublicRecord(
  db: Db,
  input: {
    loanId: string;
    url: string | null | undefined;
    chainId: number;
    read?: typeof bookHistory;
  },
): Promise<BookHistory & { available: boolean }> {
  const [loan] = await db
    .select({
      chainBook: directLoans.chainBook,
      chainLoanId: directLoans.chainLoanId,
    })
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan) throw new NotFound();
  const none = { available: false, record: null, events: [] };
  if (!input.url || !loan.chainBook || !loan.chainLoanId) return none;
  try {
    const history = await (input.read ?? bookHistory)(
      input.url,
      bookLoanKey(input.chainId, loan.chainBook, loan.chainLoanId),
    );
    return { available: true, ...history };
  } catch {
    return none;
  }
}

/**
 * What the caller's wallet can take out of the book now, read from the
 * contract: returns (`claimable`), and for a cancelled request its share
 * (`refundable`). Zero when the loan is not on the book.
 */
export async function walletClaimable(
  db: Db,
  book: DirectBookGateway,
  input: { loanId: string; userId: string },
): Promise<WalletClaimable> {
  const wallet = await boundWalletOf(db, input.userId);
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan) throw new NotFound();
  const zero = { units: "0", rupiah: 0 };
  if (!loan.chainBook || !loan.chainLoanId) {
    return { ...zero, refundable: zero, tokens: [] };
  }
  const bookAddress = loan.chainBook as Address;
  const id = loan.chainLoanId as Hex;
  const amounts = (units: bigint) => ({
    units: units.toString(),
    rupiah: Number(units / UNITS),
  });
  if (loan.product === "invoice") {
    // Whoever holds a token now is paid: ownership is read from the chain,
    // never assumed from who funded it.
    const sft = loan.chainToken as Address | null;
    if (!sft) return { ...zero, refundable: zero, tokens: [] };
    const tokens: WalletClaimable["tokens"] = [];
    let claimable = 0n;
    let refundable = 0n;
    for (const tokenId of await loanTokens(db, loan.id)) {
      const owner = await book.tokenOwner(sft, BigInt(tokenId));
      if (!owner || !isAddressEqual(owner, wallet)) continue;
      const canClaim = await book.tokenClaimable(bookAddress, BigInt(tokenId));
      const canRefund =
        loan.chainStatus === "cancelled"
          ? await book.tokenValue(sft, BigInt(tokenId))
          : 0n;
      claimable += canClaim;
      refundable += canRefund;
      tokens.push({
        tokenId,
        claimable: amounts(canClaim),
        refundable: amounts(canRefund),
      });
    }
    return { ...amounts(claimable), refundable: amounts(refundable), tokens };
  }
  const claimable = await book.claimable(bookAddress, id, wallet);
  const refundable =
    loan.chainStatus === "cancelled"
      ? await book.shareOf(bookAddress, id, wallet)
      : 0n;
  return { ...amounts(claimable), refundable: amounts(refundable), tokens: [] };
}

/** What a wallet can take out of a book now (GET /direct-loans/:id/claimable). */
export interface WalletClaimable {
  units: string;
  rupiah: number;
  refundable: { units: string; rupiah: number };
  /** An invoice: the share tokens the wallet holds now, each claimed on its own. */
  tokens: Array<{
    tokenId: string;
    claimable: { units: string; rupiah: number };
    refundable: { units: string; rupiah: number };
  }>;
}

/** Every share token a mirrored invoice minted, custody's and wallets'. */
async function loanTokens(db: Db, loanId: string): Promise<Set<string>> {
  const rows = await db
    .select({ tokenId: directBookTokens.tokenId })
    .from(directBookTokens)
    .where(eq(directBookTokens.loanId, loanId));
  return new Set(rows.map((row) => row.tokenId));
}

// ---------------------------------------------------------------- income proof and score

/**
 * Checks the invoice's proof and that no other request is financing it. The
 * lock keeps two requests from claiming one invoice at the same moment.
 */
async function provenInvoice(
  tx: Db,
  input: {
    loanId: string;
    proof: unknown;
    expected: {
      applicationRef: string;
      applicantRef: string;
      nowS: number;
      maxAgeS: number;
    };
    /** ASSUMPTION (demo): the bank source's key signs the sample e-Faktur. */
    witness: Address | undefined;
    key: Uint8Array;
    /**
     * Set only by the Builder webhook, for an outcome `results.receive`
     * verified: never from a request body.
     */
    builder?: NonNullable<ApiConfig["integrations"]["reclaim"]> | null;
  },
) {
  if (input.proof === undefined) throw new ApiError(422, "INVOICE_REQUIRED");
  // A Builder outcome only when the webhook got it from a verified result;
  // anything a request body carries is checked as a signed dev proof.
  const result = input.builder
    ? verifyBuilderInvoice(input.builder, input.proof, input.expected)
    : await verifyInvoiceProof(input.proof, {
        ...input.expected,
        trustedWitnesses: input.witness ? [input.witness] : [],
      });
  if (!result.ok) throw new ApiError(422, result.reason);
  const { invoice } = result;
  const hmac = hmacHex(
    input.key,
    `invoice:${invoice.seller.npwp}|${invoice.number}`,
  );
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`invoice:${hmac}`}))`,
  );
  const [elsewhere] = await tx
    .select({ id: directLoans.id })
    .from(directInvoices)
    .innerJoin(directLoans, eq(directLoans.id, directInvoices.loanId))
    .where(
      and(
        eq(directInvoices.invoiceHmac, hmac),
        ne(directInvoices.loanId, input.loanId),
        // An offer waiting for its answer ("verifying") holds the invoice too.
        inArray(directLoans.status, [
          "verifying",
          "open",
          "active",
          "repaid",
          "defaulted",
        ]),
      ),
    )
    .limit(1);
  if (elsewhere) throw new ApiError(409, "PROOF_REUSED");
  return { invoice, hmac, claimId: result.claimIdentifier };
}

/** The statement must end at most this many days ago. */
const FRESH_DAYS = 30;
/** A proof is fresh for a day after it was made. */
const PROOF_MAX_AGE_S = 86_400;

/** The references the owner's proof must carry. Owner only. */
export async function directBinding(
  db: Db,
  input: { loanId: string; userId: string },
): Promise<{ applicationRef: string; applicantRef: string }> {
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan || loan.borrowerUserId !== input.userId) throw new NotFound();
  return {
    applicationRef: loan.applicationRef,
    applicantRef: loan.applicantRef,
  };
}

/** What a proof for this request must be bound to. */
export function directExpectation(
  loan: { applicationRef: string; applicantRef: string },
  config: Pick<ApiConfig, "devWitnesses">,
  nowMs: number,
  trustedWitnesses?: Partial<
    Record<"bank" | "qris" | "payroll" | "ideb", Address[]>
  >,
) {
  // Every demo source is trusted, so a proof of the wrong source is named as such.
  const trusted = config.devWitnesses;
  return {
    applicationRef: loan.applicationRef,
    applicantRef: loan.applicantRef,
    nowS: Math.floor(nowMs / 1000),
    maxAgeS: PROOF_MAX_AGE_S,
    trustedWitnesses: {
      bank: trusted.bank ? [trusted.bank] : [],
      qris: trusted.qris ? [trusted.qris] : [],
      payroll: trusted.payroll ? [trusted.payroll] : [],
      ideb: trusted.ideb ? [trusted.ideb] : [],
      ...trustedWitnesses,
    },
  };
}

/**
 * Checks a bank-statement proof for a request and, if it holds, lists the
 * request for lenders with the PRD §4 score. Only the score, never the
 * statement, is kept.
 */
export async function proveDirectIncome(
  deps: {
    db: Db;
    config: Pick<
      ApiConfig,
      "devWitnesses" | "fingerprintKey" | "columnKey" | "jev"
    >;
    nowMs: number;
    verifier: ProofVerifier;
    /** Witnesses to trust per source instead of the dev witnesses (real attestors). */
    trustedWitnesses?: Partial<
      Record<"bank" | "qris" | "payroll" | "ideb", Address[]>
    >;
  },
  input: {
    loanId: string;
    proof: unknown;
    /** A credit bureau report; without one the check is left out of the score. */
    creditProof?: unknown;
    /** The invoice to finance; an invoice request cannot be scored without it. */
    invoiceProof?: unknown;
    /**
     * The Builder organization whose verified result `invoiceProof` came
     * from. Only the webhook intake sets it; a route never does.
     */
    builderInvoice?: NonNullable<ApiConfig["integrations"]["reclaim"]>;
    /** QRIS sales, the extra evidence grade B needs. */
    qrisProof?: unknown;
    /** The borrower chose to go on without QRIS: scored from the bank alone. */
    withoutQris?: boolean;
    /**
     * The sample sources: their account holder is a made-up name and every
     * borrower shares the same sample accounts, so the owner-name and
     * account-reuse checks are left out.
     */
    sampleAccount?: boolean;
    demo?: boolean;
  },
): Promise<DirectLoanView> {
  const { db, config, nowMs, verifier } = deps;
  try {
    const proven = await db.transaction(async (tx) => {
      const loan = await lock(tx, input.loanId);
      if (loan.incomeClaimId !== null) {
        throw new ApiError(409, "INCOME_ALREADY_VERIFIED");
      }
      if (loan.status !== "verifying") throw new ApiError(409, "LOAN_NOT_OPEN");

      const expected = directExpectation(
        loan,
        config,
        nowMs,
        deps.trustedWitnesses,
      );
      const result = await verifier.verify(input.proof, expected);
      if (!result.ok) {
        // The verifier requires the statement to cover at least 91 days.
        if (result.reason === "INCOMPLETE") {
          throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
        }
        throw new ApiError(422, result.reason);
      }
      if (result.source.kind !== "bank" || result.month !== null) {
        throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
      }
      const statement = result.source.data;
      let credit: IdebReport | undefined;
      if (input.creditProof !== undefined) {
        const report = await verifier.verify(input.creditProof, expected);
        if (!report.ok) throw new ApiError(422, report.reason);
        if (report.source.kind !== "ideb") {
          throw new ApiError(422, "INCOMPLETE");
        }
        credit = report.source.data;
      }
      const invoiced =
        loan.product === "invoice"
          ? await provenInvoice(tx, {
              loanId: loan.id,
              proof: input.invoiceProof,
              expected,
              witness: config.devWitnesses.bank,
              key: config.fingerprintKey,
              builder: input.builderInvoice ?? null,
            })
          : null;
      /** Settlement days from the QRIS proof, when one came. */
      let sales: Array<{ date: string }> | undefined;
      if (input.qrisProof !== undefined) {
        const shown = await verifier.verify(input.qrisProof, expected);
        if (!shown.ok) throw new ApiError(422, shown.reason);
        if (shown.source.kind !== "qris") {
          throw new ApiError(422, "INCOMPLETE");
        }
        sales = shown.source.data.settlements;
      } else if (!input.demo && !input.withoutQris) {
        // A real connection may deliver QRIS later; a demo one shares all it has.
        throw new ApiError(422, "INCOMPLETE_QRIS_EVIDENCE");
      }
      if (statement.periodEnd < addDays(isoDay(nowMs), -FRESH_DAYS)) {
        throw new ApiError(422, "STALE_DATA");
      }
      if (
        daysBetween(statement.periodStart, statement.periodEnd) + 1 <
        HISTORY_DAYS
      ) {
        throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
      }
      const accountHmac = hmacHex(
        config.fingerprintKey,
        statement.accountFingerprint,
      );
      // A rejected or cancelled request does not reserve the account: only a
      // request that went on to be funded counts as reuse.
      const [elsewhere] = await tx
        .select({ id: directLoans.id })
        .from(directLoans)
        .where(
          and(
            eq(directLoans.accountHmac, accountHmac),
            ne(directLoans.borrowerUserId, loan.borrowerUserId),
            inArray(directLoans.status, [
              "open",
              "active",
              "repaid",
              "defaulted",
            ]),
          ),
        )
        .limit(1);
      const [identity] = await tx
        .select({ nameEnc: directIdentities.nameEnc })
        .from(directIdentities)
        .where(eq(directIdentities.userId, loan.borrowerUserId));
      const ekycName =
        input.demo || input.sampleAccount || !identity?.nameEnc
          ? statement.accountHolderName
          : decryptJson<string>(config.columnKey, identity.nameEnc);
      const features = await timed("score:read-history", () =>
        extractHistoryAsync(jevExtractorOf(config), {
          statement,
          applicant: {
            ekycName,
            applicationDate: addDays(statement.periodEnd, 1),
            accountReusedByOtherApplicant:
              !input.demo && !input.sampleAccount && elsewhere !== undefined,
          },
        }),
      );
      const [defaulted] = await tx
        .select({ id: directLoans.id })
        .from(directLoans)
        .where(
          and(
            eq(directLoans.borrowerUserId, loan.borrowerUserId),
            // The flag clears once the debt is paid (PRD §7).
            eq(directLoans.status, "defaulted"),
          ),
        )
        .limit(1);
      const [banned] = await tx
        .select({ userId: blacklist.userId })
        .from(blacklist)
        .where(eq(blacklist.userId, loan.borrowerUserId))
        .limit(1);
      const shared = {
        statement,
        features,
        defaultedBefore: defaulted !== undefined || banned !== undefined,
        // Skipping QRIS leaves the QRIS gate out instead of counting zero months.
        ...(sales === undefined && input.withoutQris
          ? {}
          : { qrisMonths: qrisMonths(sales ?? [], features.window) }),
        ...(credit ? { externalCheck: externalCheckOf(credit) } : {}),
      };
      let score: DirectScore | InvoiceScore;
      let terms: { requested?: number; tenorDays?: number; aprBps?: number } =
        {};
      if (invoiced) {
        const { invoice } = invoiced;
        const scored = scoreInvoice({
          ...shared,
          invoice,
          today: isoDay(nowMs),
        });
        score = scored;
        terms = {
          requested: Math.floor(
            (invoice.amount * (SEGMENT_PARAMS.small.advanceBps ?? 0)) / 10_000,
          ),
          tenorDays: Math.max(0, scored.termDays),
          // Level 2 is priced by its grade; level 1 by its first lender.
          aprBps: scored.aprBps,
        };
        await tx.insert(directInvoices).values({
          loanId: loan.id,
          invoiceHmac: invoiced.hmac,
          buyerName: invoice.buyer.name,
          amount: invoice.amount,
          issueDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          buyerPayments: invoice.buyerPayments.length,
          claimId: invoiced.claimId,
        });
      } else {
        const termMonths = monthsOf(loan);
        if (termMonths === null) throw new InvalidRequest();
        score = scoreDirect({
          ...shared,
          requested: loan.requested,
          termMonths,
          ...(loan.maxAprBps === null ? {} : { maxAprBps: loan.maxAprBps }),
        });
      }
      const rejected = score.rejectReason !== null;

      const [row] = await tx
        .update(directLoans)
        .set({
          // A passing request waits, still unlisted, for the borrower's yes.
          status: rejected ? "rejected" : "verifying",
          ...terms,
          principal: score.principal,
          grade: score.grade,
          score: score.score,
          dscrBps: Math.round(score.dscr * 10_000),
          subscores: score.subscores,
          rulesVersion: score.rulesVersion,
          monthlyIncome: score.monthlyRevenue,
          rejectReason: score.rejectReason,
          accountHmac,
          incomeClaimId: result.claimIdentifier,
          verifiedAt: new Date(nowMs),
          ...(rejected ? { closedAt: new Date(nowMs) } : {}),
        })
        .where(eq(directLoans.id, loan.id))
        .returning();
      if (!row) throw new Error("direct loan update returned no row");
      await audit(tx, {
        actorUserId: loan.borrowerUserId,
        action: "direct_loan.verified",
        objectType: "direct_loan",
        objectId: loan.id,
        meta: { grade: score.grade, listed: !rejected },
      });
      return row;
    });
    return one(db, proven, proven.borrowerUserId, nowMs);
  } catch (error) {
    // The same proof sent for another request.
    if (isUniqueViolation(error, ["direct_loans_income_claim_id_unique"])) {
      throw new ApiError(409, "PROOF_REUSED");
    }
    throw error;
  }
}

/** The score version the level 1 rules run under. */
export const DIRECT_RULES_VERSION = DIRECT_RULES.version;

/** What a running loan still takes: installments and late fee. */
export async function loanOwed(
  db: Db,
  loan: LoanRow,
  nowMs: number,
): Promise<number> {
  const current = await one(db, loan, loan.borrowerUserId, nowMs);
  return current.outstanding + current.lateFee;
}

// ---------------------------------------------------------------- repayment on the payment page

const REPAYMENT_REFERENCE = /^wt-repay-([0-9a-f-]{36})-/;

/**
 * A payment page that pays a running loan: the payer picks the method there.
 * The money passes through the borrower's saldo, so a page paid twice or too
 * late is never lost.
 */
export async function startRepayment(
  db: Db,
  config: ApiConfig,
  input: {
    loanId: string;
    userId: string;
    amount: number;
    returnUrl?: string;
    nowMs: number;
  },
) {
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan || loan.borrowerUserId !== input.userId) throw new NotFound();
  const owed = await loanOwed(db, loan, input.nowMs);
  if (owed <= 0) throw new ApiError(409, "LOAN_NOT_ACTIVE");
  return startTopup(db, config, {
    userId: input.userId,
    // The page has its own floor and ceiling; anything extra stays as saldo.
    amount: Math.max(MIN_TOPUP, Math.min(input.amount, owed, MAX_TOPUP)),
    ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}),
    referenceId: `wt-repay-${loan.id}-${randomUUID()}`,
    description: "Bayar pinjaman Lokartha",
  });
}

/**
 * Adds a paid QRIS code to the saldo and, when it was for a loan, pays the loan
 * with it. A loan that can no longer take it leaves the money in the saldo.
 */
export async function settleTopup(
  db: Db,
  input: {
    referenceId: string;
    amount: number;
    nowMs: number;
    chain?: DirectChain | undefined;
  },
): Promise<void> {
  const settled = await settleWalletTopup(db, input);
  const loanId = REPAYMENT_REFERENCE.exec(input.referenceId)?.[1];
  if (!settled || !loanId) return;
  try {
    await payDirectLoan(db, {
      loanId,
      userId: settled.userId,
      amount: settled.amount,
      nowMs: input.nowMs,
      chain: input.chain,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
}

// ---------------------------------------------------------------- metrics

/** What PRD §10 asks to measure before setting any target, as plain counts. */
export async function directMetrics(db: Db, nowMs: number) {
  const loans = await db.select().from(directLoans);
  const installments = await db.select().from(directInstallments);
  const scored = loans.filter((loan) => loan.incomeClaimId !== null);
  const listed = loans.filter((loan) => loan.listedAt !== null);
  const disbursed = loans.filter((loan) => loan.fundedAt !== null);
  const today = isoDay(nowMs);
  const lastDue = (loanId: string) =>
    installments
      .filter((row) => row.loanId === loanId)
      .reduce((last, row) => (row.dueDate > last ? row.dueDate : last), "");
  // Loans whose time is up, or that finished early.
  const due = disbursed.filter(
    (loan) => loan.status === "repaid" || lastDue(loan.id) < today,
  );
  return {
    scored: scored.length,
    passed: scored.filter((loan) => loan.status !== "rejected").length,
    listed: listed.length,
    filledInTime: listed.filter((loan) => loan.fundedAt !== null).length,
    disbursed: disbursed.length,
    defaulted: disbursed.filter((loan) => loan.defaultedAt !== null).length,
    due: due.length,
    repaidOnTime: due.filter(
      (loan) =>
        loan.status === "repaid" &&
        loan.closedAt !== null &&
        isoDay(loan.closedAt.getTime()) <= lastDue(loan.id),
    ).length,
    /** Mean hours from the request to the money, over disbursed loans. */
    hoursToDisburse:
      disbursed.length === 0
        ? null
        : Math.round(
            sum(
              disbursed.map(
                (loan) =>
                  (loan.fundedAt as Date).getTime() - loan.createdAt.getTime(),
              ),
            ) /
              disbursed.length /
              3_600_000,
          ),
  };
}
