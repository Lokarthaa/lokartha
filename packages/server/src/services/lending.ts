import { randomInt } from "node:crypto";
import {
  addDaysIso,
  buildSchedule,
  DAYS_PER_MONTH,
  daysBetweenIso,
  escalationLevel,
  GUARANTORS_MAX,
  GUARANTORS_MIN,
  type IcsResult,
  isoDay,
  LOAN_MONTHS,
  type PricedGrade,
  QRIS_INSTALLMENT_BPS,
  SEGMENT_PARAMS,
  SENIOR_RATE_BPS,
  type Segment,
  seniorEntitlement,
  sizeFinancing,
  splitTranches,
  waterfall,
} from "@lokartha/shared";
import { and, asc, eq, sql, sum } from "drizzle-orm";
import type { ApplicationRow } from "../auth/guards";
import { decryptJson } from "../crypto";
import type { Db } from "../db/client";
import {
  applications,
  blacklist,
  borrowers,
  invoices,
  koperasiCapital,
  loanEvents,
  loanInstallments,
  loanPayments,
  loans,
  neobankAccounts,
  neobankTransactions,
  payoutAccounts,
  seniorPoolLedger,
  seniorPositions,
  sftTokens,
  xenditTransactions,
} from "../db/schema";
import { ApiError } from "../errors";
import {
  createPayout,
  createQrisPayment,
  type PayoutBank,
  XenditError,
} from "../integrations/xendit";
import { audit } from "./audit";

export type LoanRow = typeof loans.$inferSelect;
type InstallmentRow = typeof loanInstallments.$inferSelect;

const SENIOR_LOCK = 0x5e_11_00_01;

async function lockSeniorPool(tx: Db): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${SENIOR_LOCK})`);
}

async function lockKoperasiCapital(tx: Db, koperasiId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`capital:${koperasiId}`}))`,
  );
}

// ---------------------------------------------------------------- balances

export async function koperasiCapitalBalance(
  tx: Db,
  koperasiId: string,
): Promise<number> {
  const [row] = await tx
    .select({ total: sum(koperasiCapital.amount) })
    .from(koperasiCapital)
    .where(eq(koperasiCapital.koperasiId, koperasiId));
  return Number(row?.total ?? 0);
}

export interface SeniorPoolState {
  cash: number;
  outstanding: number;
  nav: number;
  totalShares: number;
}

export async function seniorPoolState(tx: Db): Promise<SeniorPoolState> {
  const [ledger] = await tx
    .select({
      cash: sum(seniorPoolLedger.cash),
      outstanding: sum(seniorPoolLedger.outstanding),
    })
    .from(seniorPoolLedger);
  const [shares] = await tx
    .select({ total: sum(seniorPositions.shares) })
    .from(seniorPositions);
  const cash = Number(ledger?.cash ?? 0);
  const outstanding = Number(ledger?.outstanding ?? 0);
  return {
    cash,
    outstanding,
    nav: cash + outstanding,
    totalShares: Number(shares?.total ?? 0),
  };
}

// ---------------------------------------------------------------- neobank

async function neobankAccount(tx: Db, userId: string) {
  const [existing] = await tx
    .select()
    .from(neobankAccounts)
    .where(eq(neobankAccounts.userId, userId))
    .for("update");
  if (existing) return existing;
  const accountNumber = `8808${String(randomInt(0, 1e10)).padStart(10, "0")}`;
  const [created] = await tx
    .insert(neobankAccounts)
    .values({ userId, accountNumber })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [row] = await tx
    .select()
    .from(neobankAccounts)
    .where(eq(neobankAccounts.userId, userId))
    .for("update");
  if (!row) throw new Error("neobank account missing");
  return row;
}

/** The card balance is the sum of its transactions. */
async function neobankBalance(tx: Db, userId: string): Promise<number> {
  const [row] = await tx
    .select({ total: sum(neobankTransactions.amount) })
    .from(neobankTransactions)
    .where(eq(neobankTransactions.userId, userId));
  return Number(row?.total ?? 0);
}

async function moveNeobank(
  tx: Db,
  userId: string,
  kind: (typeof neobankTransactions.$inferInsert)["kind"],
  amount: number,
  loanId: string | null,
  note?: string,
): Promise<number> {
  // The locked account row serialises moves, so the sum cannot change under us.
  await neobankAccount(tx, userId);
  const balance = (await neobankBalance(tx, userId)) + amount;
  if (balance < 0) throw new ApiError(409, "INSUFFICIENT_BALANCE");
  await tx
    .insert(neobankTransactions)
    .values({ userId, kind, amount, loanId, note: note ?? null });
  return balance;
}

export async function neobankView(db: Db, userId: string) {
  return db.transaction(async (tx) => {
    const account = await neobankAccount(tx, userId);
    const history = await tx
      .select()
      .from(neobankTransactions)
      .where(eq(neobankTransactions.userId, userId))
      .orderBy(sql`${neobankTransactions.createdAt} desc`)
      .limit(50);
    return {
      accountNumber: account.accountNumber,
      balance: await neobankBalance(tx, userId),
      transactions: history.map((row) => ({
        id: row.id,
        kind: row.kind,
        amount: row.amount,
        loanId: row.loanId,
        note: row.note,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  });
}

export async function neobankTopUp(
  db: Db,
  userId: string,
  amount: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await moveNeobank(
      tx,
      userId,
      "topup",
      amount,
      null,
      "Setoran tunai (tiruan)",
    );
  });
}

// ---------------------------------------------------------------- decision

export interface DecisionChecks {
  secondSourceVerified?: boolean;
  guarantors?: string[];
  resurvey?: boolean;
}

async function event(
  tx: Db,
  loanId: string,
  kind: (typeof loanEvents.$inferInsert)["kind"],
  actorUserId: string | null,
  note?: string | null,
  params: Record<string, unknown> = {},
): Promise<void> {
  await tx
    .insert(loanEvents)
    .values({ loanId, kind, actorUserId, note: note ?? null, params });
}

async function setApplicationStatus(
  tx: Db,
  applicationId: string,
  status: (typeof applications.$inferInsert)["status"],
): Promise<void> {
  await tx
    .update(applications)
    .set({ status })
    .where(eq(applications.id, applicationId));
}

function tenorDaysOf(application: ApplicationRow): number {
  return application.tenorDays ?? application.tenorMonths * DAYS_PER_MONTH;
}

type Repayment = "monthly" | "bullet";

/**
 * The plan of a loan from its stored term. A monthly loan's days are whole 30-day months (the
 * application and the migration keep them so); a bullet loan's days are its single term.
 */
function planOf(input: {
  principal: number;
  aprBps: number;
  repayment: Repayment;
  /** Days for a bullet loan, whole months of days for a monthly one. */
  tenorDays: number;
  startDate: string;
  waiveInterestFirst?: number;
}) {
  const { repayment, tenorDays, ...rest } = input;
  return repayment === "monthly"
    ? buildSchedule({
        ...rest,
        repayment,
        termMonths: tenorDays / DAYS_PER_MONTH,
      })
    : buildSchedule({ ...rest, repayment, tenorDays });
}

/**
 * Creates the financing of a scored application once (PRD §4.2): grade A is
 * approved and funded at once, D is rejected, B and C wait for the koperasi.
 * A small-segment application waits for its verified invoice. Idempotent.
 */
export async function ensureLoan(
  db: Db,
  application: ApplicationRow,
  score: IcsResult,
  actorUserId: string,
): Promise<LoanRow | null> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(loans)
      .where(eq(loans.applicationId, application.id));
    if (existing) return existing;

    const segment = application.segment as Segment;
    let invoiceAmount: number | undefined;
    if (segment === "small") {
      const [invoice] = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.applicationId, application.id));
      if (!invoice?.verifiedAt) return null;
      invoiceAmount = invoice.amount;
    }

    const [borrower] = await tx
      .select({ userId: borrowers.userId })
      .from(borrowers)
      .where(eq(borrowers.id, application.borrowerId));
    const [banned] = borrower
      ? await tx
          .select()
          .from(blacklist)
          .where(eq(blacklist.userId, borrower.userId))
      : [];

    const params = SEGMENT_PARAMS[segment];
    const priced: PricedGrade = score.grade === "D" ? "C" : score.grade;
    const sizing = sizeFinancing({
      segment,
      grade: priced,
      requested: application.amount,
      monthlyRevenue: score.confidenceBand.lower,
      ...(invoiceAmount !== undefined ? { invoiceAmount } : {}),
    });
    const rejectReason =
      banned !== undefined
        ? "Pemohon ada di daftar hitam."
        : score.grade === "D"
          ? "Peringkat D: ditolak otomatis."
          : score.grade === "C" && segment !== "micro"
            ? "Peringkat C hanya untuk segmen mikro."
            : sizing.blocker
              ? "Plafon di bawah batas minimum segmen."
              : null;
    const { junior, senior } = splitTranches(
      sizing.principal,
      params.juniorBps,
    );
    const tenorDays = tenorDaysOf(application);
    const status =
      rejectReason !== null
        ? "rejected"
        : score.grade === "A"
          ? "awaiting_funding"
          : "under_review";

    const [loan] = await tx
      .insert(loans)
      .values({
        applicationId: application.id,
        koperasiId: application.koperasiId,
        borrowerId: application.borrowerId,
        segment,
        status,
        grade: score.grade,
        decisionMode: status === "under_review" ? "pending" : "auto",
        decisionNote: rejectReason,
        requested: application.amount,
        creditLine: sizing.creditLine,
        principal: sizing.principal,
        aprBps: sizing.aprBps,
        tenorDays,
        repayment: params.repayment,
        juniorBps: params.juniorBps,
        juniorAmount: junior,
        seniorAmount: senior,
        seniorRateBps: SENIOR_RATE_BPS,
        seniorOwed: seniorEntitlement(senior, SENIOR_RATE_BPS, tenorDays),
      })
      .returning();
    if (!loan) throw new Error("loan insert returned no row");

    await setApplicationStatus(
      tx,
      application.id,
      status === "rejected"
        ? "rejected"
        : status === "under_review"
          ? "under_review"
          : "approved",
    );
    if (status !== "under_review") {
      await event(tx, loan.id, "decided", null, rejectReason, {
        decision: status === "rejected" ? "reject" : "approve",
        mode: "auto",
        grade: score.grade,
      });
    }
    await audit(tx, {
      actorUserId,
      action: "loan.created",
      objectType: "loan",
      objectId: loan.id,
      meta: { applicationId: application.id, status, grade: score.grade },
    });
    return loan;
  });
}

/** The koperasi officer's decision on a grade B or C financing (PRD §4.2, §6.1 step 4). */
export async function decideLoan(
  db: Db,
  input: {
    loanId: string;
    officerUserId: string;
    decision: "approve" | "reject";
    note: string;
    checks: DecisionChecks;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [loan] = await tx
      .select()
      .from(loans)
      .where(eq(loans.id, input.loanId))
      .for("update");
    if (!loan) throw new ApiError(404, "NOT_FOUND");
    if (loan.status !== "under_review") {
      throw new ApiError(409, "ALREADY_DECIDED");
    }
    if (input.decision === "approve") {
      if (loan.grade === "B" && !input.checks.secondSourceVerified) {
        throw new ApiError(422, "SECOND_SOURCE_REQUIRED");
      }
      const guarantors = input.checks.guarantors ?? [];
      if (
        loan.grade === "C" &&
        !input.checks.resurvey &&
        (guarantors.length < GUARANTORS_MIN ||
          guarantors.length > GUARANTORS_MAX)
      ) {
        throw new ApiError(422, "GROUP_LIABILITY_REQUIRED");
      }
    }
    const status =
      input.decision === "approve" ? "awaiting_funding" : "rejected";
    await tx
      .update(loans)
      .set({
        status,
        decisionMode: "officer",
        decidedBy: input.officerUserId,
        decisionNote: input.note,
        checks: input.checks,
        ...(status === "rejected" ? { closedAt: new Date() } : {}),
      })
      .where(eq(loans.id, loan.id));
    await setApplicationStatus(
      tx,
      loan.applicationId,
      status === "rejected" ? "rejected" : "approved",
    );
    await event(tx, loan.id, "decided", input.officerUserId, input.note, {
      decision: input.decision,
      mode: "officer",
      checks: input.checks,
    });
    await audit(tx, {
      actorUserId: input.officerUserId,
      action: `loan.${input.decision === "approve" ? "approved" : "rejected"}`,
      objectType: "loan",
      objectId: loan.id,
      meta: { applicationId: loan.applicationId },
    });
  });
}

// ---------------------------------------------------------------- funding

export type FundingResult =
  | { funded: true }
  | {
      funded: false;
      reason: "JUNIOR_CAPITAL_SHORT" | "SENIOR_LIQUIDITY_SHORT";
      needed: number;
      available: number;
    }
  | { funded: false; reason: "PAYOUT_ACCOUNT_MISSING" };

/** How funded loans reach the borrower: the mock card, or a Xendit payout. */
export interface FundingOptions {
  xendit?: { secretKey: string; columnKey: Uint8Array } | undefined;
}

/**
 * Funds an approved financing (PRD §5.1, §6.1 steps 5–6): the koperasi's
 * junior share and the Senior Pool's share move out, an SFT records the
 * claim, the principal lands on the borrower's neobank card and the schedule
 * starts. Nothing moves unless both tranches are covered.
 */
export async function fundLoan(
  db: Db,
  loanId: string,
  nowMs: number,
  actorUserId: string | null,
  options: FundingOptions = {},
): Promise<FundingResult> {
  let payout: {
    referenceId: string;
    amount: number;
    borrowerId: string;
  } | null = null;
  const result = await db.transaction(async (tx): Promise<FundingResult> => {
    const [loan] = await tx
      .select()
      .from(loans)
      .where(eq(loans.id, loanId))
      .for("update");
    if (!loan) throw new ApiError(404, "NOT_FOUND");
    if (loan.status !== "awaiting_funding") return { funded: true };
    if (options.xendit) {
      const [account] = await tx
        .select({ id: payoutAccounts.borrowerId })
        .from(payoutAccounts)
        .where(eq(payoutAccounts.borrowerId, loan.borrowerId));
      if (!account) return { funded: false, reason: "PAYOUT_ACCOUNT_MISSING" };
    }

    await lockKoperasiCapital(tx, loan.koperasiId);
    await lockSeniorPool(tx);
    const capital = await koperasiCapitalBalance(tx, loan.koperasiId);
    if (capital < loan.juniorAmount) {
      return {
        funded: false,
        reason: "JUNIOR_CAPITAL_SHORT",
        needed: loan.juniorAmount,
        available: capital,
      };
    }
    const pool = await seniorPoolState(tx);
    if (pool.cash < loan.seniorAmount) {
      return {
        funded: false,
        reason: "SENIOR_LIQUIDITY_SHORT",
        needed: loan.seniorAmount,
        available: pool.cash,
      };
    }

    await tx.insert(koperasiCapital).values({
      koperasiId: loan.koperasiId,
      kind: "allocate",
      amount: -loan.juniorAmount,
      loanId: loan.id,
      actorUserId,
    });
    await tx.insert(seniorPoolLedger).values({
      kind: "fund",
      cash: -loan.seniorAmount,
      outstanding: loan.seniorAmount,
      loanId: loan.id,
    });

    const [application] = await tx
      .select({
        applicationRef: applications.applicationRef,
        borrowerUserId: borrowers.userId,
        applicantRef: borrowers.applicantRef,
      })
      .from(applications)
      .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
      .where(eq(applications.id, loan.applicationId));
    if (!application) throw new Error("application of the loan is missing");
    const [invoice] = await tx
      .select({ number: invoices.number })
      .from(invoices)
      .where(eq(invoices.applicationId, loan.applicationId));
    await tx.insert(sftTokens).values({
      loanId: loan.id,
      kind: loan.segment === "small" ? "invoice" : "cashflow",
      slot: invoice
        ? `faktur:${invoice.number}`
        : `debitur:${application.applicantRef}`,
    });

    const startDate = isoDay(nowMs);
    const schedule = planOf({
      principal: loan.principal,
      aprBps: loan.aprBps,
      tenorDays: loan.tenorDays,
      repayment: loan.repayment as Repayment,
      startDate,
    });
    await tx.insert(loanInstallments).values(
      schedule.map((row) => ({
        loanId: loan.id,
        seq: row.seq,
        dueDate: row.dueDate,
        principal: row.principal,
        interest: row.interest,
      })),
    );

    const now = new Date(nowMs);
    await tx
      .update(loans)
      .set({ status: "active", disbursedAt: now })
      .where(eq(loans.id, loan.id));
    await setApplicationStatus(tx, loan.applicationId, "active");
    await event(tx, loan.id, "funded", actorUserId, null, {
      junior: loan.juniorAmount,
      senior: loan.seniorAmount,
    });
    if (options.xendit) {
      // The payout is sent after this commits; its webhook marks it disbursed.
      const referenceId = `payout-${loan.id}`;
      await tx.insert(xenditTransactions).values({
        kind: "payout",
        loanId: loan.id,
        referenceId,
        amount: loan.principal,
        status: "PENDING",
      });
      payout = {
        referenceId,
        amount: loan.principal,
        borrowerId: loan.borrowerId,
      };
    } else {
      await moveNeobank(
        tx,
        application.borrowerUserId,
        "disbursement",
        loan.principal,
        loan.id,
        "Pencairan pinjaman",
      );
      await event(tx, loan.id, "disbursed", actorUserId, null, {
        amount: loan.principal,
      });
    }
    return { funded: true };
  });
  if (payout && options.xendit) {
    await sendPayout(db, options.xendit, payout, nowMs);
  }
  return result;
}

async function sendPayout(
  db: Db,
  xendit: NonNullable<FundingOptions["xendit"]>,
  payout: { referenceId: string; amount: number; borrowerId: string },
  nowMs: number,
): Promise<void> {
  const [account] = await db
    .select()
    .from(payoutAccounts)
    .where(eq(payoutAccounts.borrowerId, payout.borrowerId));
  if (!account) return;
  try {
    const created = await createPayout(xendit.secretKey, {
      referenceId: payout.referenceId,
      amount: payout.amount,
      bank: account.bankCode as PayoutBank,
      accountNumber: decryptJson<string>(
        xendit.columnKey,
        account.accountNumberEnc,
      ),
      accountHolder: account.accountHolder,
      description: "Pinjaman Lokartha",
    });
    await db
      .update(xenditTransactions)
      .set({
        xenditId: created.id,
        status: created.status,
        updatedAt: new Date(nowMs),
      })
      .where(eq(xenditTransactions.referenceId, payout.referenceId));
  } catch (error) {
    const code = error instanceof XenditError ? error.code : "REQUEST_FAILED";
    await settlePayout(db, {
      referenceId: payout.referenceId,
      status: "FAILED",
      failureCode: code,
      nowMs,
    });
  }
}

/** A payout status from Xendit (webhook or the create call). Idempotent. */
export async function settlePayout(
  db: Db,
  input: {
    referenceId: string;
    status: string;
    failureCode?: string | null;
    nowMs: number;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(xenditTransactions)
      .where(
        and(
          eq(xenditTransactions.referenceId, input.referenceId),
          eq(xenditTransactions.kind, "payout"),
        ),
      )
      .for("update");
    if (!row || row.status === "SUCCEEDED" || row.status === input.status)
      return;
    await tx
      .update(xenditTransactions)
      .set({
        status: input.status,
        failureCode: input.failureCode ?? null,
        updatedAt: new Date(input.nowMs),
      })
      .where(eq(xenditTransactions.id, row.id));
    if (input.status === "SUCCEEDED") {
      await event(tx, row.loanId, "disbursed", null, "Ditransfer via Xendit", {
        amount: row.amount,
      });
    } else if (
      ["FAILED", "REJECTED", "REVERSED", "CANCELLED", "EXPIRED"].includes(
        input.status,
      )
    ) {
      await event(
        tx,
        row.loanId,
        "payout_failed",
        null,
        input.failureCode ?? null,
        {
          status: input.status,
        },
      );
    }
  });
}

/** A dynamic QRIS code for paying `amount` of an active loan (PRD §7.1). */
export async function createLoanQris(
  db: Db,
  secretKey: string,
  input: { loanId: string; amount: number; nowMs: number },
): Promise<{ referenceId: string; qrString: string; amount: number }> {
  const owed = (await dueInstallments(db, input.loanId)).reduce(
    (total, row) => total + owedOn(row),
    0,
  );
  const amount = Math.min(input.amount, owed);
  if (amount <= 0) throw new ApiError(409, "LOAN_NOT_ACTIVE");
  const referenceId = `qris-${input.loanId}-${input.nowMs}`;
  const qr = await createQrisPayment(secretKey, {
    referenceId,
    amount,
    description: "Cicilan Lokartha",
  });
  await db.insert(xenditTransactions).values({
    kind: "qris",
    loanId: input.loanId,
    referenceId,
    xenditId: qr.paymentRequestId,
    amount,
    status: qr.status,
    qrString: qr.qrString,
  });
  return { referenceId, qrString: qr.qrString, amount };
}

/** A captured QRIS payment (Xendit `payment.capture`): applied once, down the waterfall. */
export async function settleQris(
  db: Db,
  input: { referenceId: string; amount: number; nowMs: number },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(xenditTransactions)
      .where(
        and(
          eq(xenditTransactions.referenceId, input.referenceId),
          eq(xenditTransactions.kind, "qris"),
        ),
      )
      .for("update");
    if (!row || row.status === "SUCCEEDED") return;
    await tx
      .update(xenditTransactions)
      .set({ status: "SUCCEEDED", updatedAt: new Date(input.nowMs) })
      .where(eq(xenditTransactions.id, row.id));
    const [loan] = await tx
      .select()
      .from(loans)
      .where(eq(loans.id, row.loanId))
      .for("update");
    if (loan?.status === "active") {
      await applyPayment(tx, loan, input.amount, "xendit_qris", input.nowMs);
    }
  });
}

/** Funds every approved financing that now fits, oldest first (after a deposit). */
export async function fundWaiting(
  db: Db,
  nowMs: number,
  koperasiId?: string,
  options: FundingOptions = {},
): Promise<void> {
  const waiting = await db
    .select({ id: loans.id })
    .from(loans)
    .where(
      koperasiId
        ? and(
            eq(loans.status, "awaiting_funding"),
            eq(loans.koperasiId, koperasiId),
          )
        : eq(loans.status, "awaiting_funding"),
    )
    .orderBy(asc(loans.createdAt));
  for (const { id } of waiting) await fundLoan(db, id, nowMs, null, options);
}

// ---------------------------------------------------------------- capital

export async function moveKoperasiCapital(
  db: Db,
  input: {
    koperasiId: string;
    actorUserId: string;
    kind: "deposit" | "withdraw";
    amount: number;
  },
): Promise<number> {
  return db.transaction(async (tx) => {
    await lockKoperasiCapital(tx, input.koperasiId);
    const balance = await koperasiCapitalBalance(tx, input.koperasiId);
    const delta = input.kind === "deposit" ? input.amount : -input.amount;
    if (balance + delta < 0) throw new ApiError(409, "INSUFFICIENT_BALANCE");
    await tx.insert(koperasiCapital).values({
      koperasiId: input.koperasiId,
      kind: input.kind,
      amount: delta,
      actorUserId: input.actorUserId,
    });
    await audit(tx, {
      actorUserId: input.actorUserId,
      action: `koperasi_capital.${input.kind}`,
      objectType: "koperasi",
      objectId: input.koperasiId,
      meta: { koperasiId: input.koperasiId },
    });
    return balance + delta;
  });
}

// ---------------------------------------------------------------- senior pool

export async function seniorDeposit(
  db: Db,
  userId: string,
  amount: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSeniorPool(tx);
    const pool = await seniorPoolState(tx);
    const shares =
      pool.totalShares === 0 || pool.nav <= 0
        ? amount
        : Math.floor((amount * pool.totalShares) / pool.nav);
    await tx.insert(seniorPoolLedger).values({
      kind: "deposit",
      cash: amount,
      userId,
    });
    await tx
      .insert(seniorPositions)
      .values({ userId, shares })
      .onConflictDoUpdate({
        target: seniorPositions.userId,
        set: { shares: sql`${seniorPositions.shares} + ${shares}` },
      });
    await audit(tx, {
      actorUserId: userId,
      action: "senior_pool.deposit",
      objectType: "senior_pool",
      objectId: userId,
    });
  });
}

export async function seniorWithdraw(
  db: Db,
  userId: string,
  amount: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSeniorPool(tx);
    const pool = await seniorPoolState(tx);
    const [position] = await tx
      .select()
      .from(seniorPositions)
      .where(eq(seniorPositions.userId, userId))
      .for("update");
    if (!position || pool.totalShares === 0) {
      throw new ApiError(409, "INSUFFICIENT_BALANCE");
    }
    const burn = Math.ceil((amount * pool.totalShares) / pool.nav);
    if (burn > position.shares) throw new ApiError(409, "INSUFFICIENT_BALANCE");
    if (amount > pool.cash) throw new ApiError(409, "POOL_LIQUIDITY_SHORT");
    await tx.insert(seniorPoolLedger).values({
      kind: "withdraw",
      cash: -amount,
      userId,
    });
    await tx
      .update(seniorPositions)
      .set({ shares: position.shares - burn })
      .where(eq(seniorPositions.userId, userId));
    await audit(tx, {
      actorUserId: userId,
      action: "senior_pool.withdraw",
      objectType: "senior_pool",
      objectId: userId,
    });
  });
}

// ---------------------------------------------------------------- repayment

const owedOn = (row: InstallmentRow) => row.principal + row.interest - row.paid;

/** What a loan has paid to each tranche so far, from its payments. */
async function paidSplit(
  tx: Db,
  loanId: string,
): Promise<{ senior: number; junior: number }> {
  const [row] = await tx
    .select({
      senior: sum(loanPayments.seniorPart),
      junior: sum(loanPayments.juniorPart),
    })
    .from(loanPayments)
    .where(eq(loanPayments.loanId, loanId));
  return { senior: Number(row?.senior ?? 0), junior: Number(row?.junior ?? 0) };
}

async function dueInstallments(tx: Db, loanId: string) {
  return tx
    .select()
    .from(loanInstallments)
    .where(
      and(
        eq(loanInstallments.loanId, loanId),
        eq(loanInstallments.status, "due"),
      ),
    )
    .orderBy(asc(loanInstallments.seq));
}

/** Days past the oldest unpaid due date, 0 when current (PRD §7.2). */
export function daysPastDue(rows: InstallmentRow[], today: string): number {
  const overdue = rows.find(
    (row) => row.status === "due" && row.dueDate < today && owedOn(row) > 0,
  );
  return overdue ? daysBetweenIso(overdue.dueDate, today) : 0;
}

/**
 * Applies a payment to the installments in order, then splits it down the
 * waterfall (PRD §5.2): Senior Pool first, the koperasi's junior after.
 * Returns the amount actually applied (capped at what is owed).
 */
async function applyPayment(
  tx: Db,
  loan: LoanRow,
  amount: number,
  source: "neobank" | "qris_split" | "xendit_qris",
  nowMs: number,
): Promise<number> {
  const rows = await dueInstallments(tx, loan.id);
  let left = amount;
  for (const row of rows) {
    if (left <= 0) break;
    const pay = Math.min(left, owedOn(row));
    left -= pay;
    const paid = row.paid + pay;
    const done = paid >= row.principal + row.interest;
    await tx
      .update(loanInstallments)
      .set({
        paid,
        ...(done ? { status: "paid" as const, paidAt: new Date(nowMs) } : {}),
      })
      .where(eq(loanInstallments.id, row.id));
  }
  const applied = amount - left;
  if (applied <= 0) return 0;

  const { senior: seniorPaid } = await paidSplit(tx, loan.id);
  const split = waterfall(applied, loan.seniorOwed, seniorPaid);
  const principalBefore = Math.min(seniorPaid, loan.seniorAmount);
  const principalAfter = Math.min(seniorPaid + split.senior, loan.seniorAmount);
  if (split.senior > 0) {
    await lockSeniorPool(tx);
    await tx.insert(seniorPoolLedger).values({
      kind: "repay",
      cash: split.senior,
      outstanding: -(principalAfter - principalBefore),
      loanId: loan.id,
    });
  }
  if (split.junior > 0) {
    await tx.insert(koperasiCapital).values({
      koperasiId: loan.koperasiId,
      kind: "return",
      amount: split.junior,
      loanId: loan.id,
    });
  }
  await tx.insert(loanPayments).values({
    loanId: loan.id,
    amount: applied,
    source,
    seniorPart: split.senior,
    juniorPart: split.junior,
  });

  const remaining = await dueInstallments(tx, loan.id);
  if (remaining.length === 0) {
    await tx
      .update(loans)
      .set({ status: "repaid", closedAt: new Date(nowMs) })
      .where(eq(loans.id, loan.id));
    await tx
      .update(sftTokens)
      .set({ status: "redeemed" })
      .where(eq(sftTokens.loanId, loan.id));
    await event(tx, loan.id, "repaid", null);
  }
  return applied;
}

async function lockActiveLoan(tx: Db, loanId: string): Promise<LoanRow> {
  const [loan] = await tx
    .select()
    .from(loans)
    .where(eq(loans.id, loanId))
    .for("update");
  if (!loan) throw new ApiError(404, "NOT_FOUND");
  if (loan.status !== "active") throw new ApiError(409, "LOAN_NOT_ACTIVE");
  return loan;
}

/** The borrower pays from their neobank balance. */
export async function payFromNeobank(
  db: Db,
  input: { loanId: string; userId: string; amount: number; nowMs: number },
): Promise<number> {
  return db.transaction(async (tx) => {
    const loan = await lockActiveLoan(tx, input.loanId);
    const owed = (await dueInstallments(tx, loan.id)).reduce(
      (total, row) => total + owedOn(row),
      0,
    );
    const amount = Math.min(input.amount, owed);
    await moveNeobank(
      tx,
      input.userId,
      "installment",
      -amount,
      loan.id,
      "Bayar cicilan",
    );
    return applyPayment(tx, loan, amount, "neobank", input.nowMs);
  });
}

/**
 * A QRIS sale on the borrower's merchant account (PRD §7.1): 90% lands on the
 * card, 10% goes straight to the installments of their active loan.
 */
export async function qrisSale(
  db: Db,
  input: { userId: string; amount: number; nowMs: number },
): Promise<{ toBalance: number; toInstallment: number }> {
  return db.transaction(async (tx) => {
    const [active] = await tx
      .select({ id: loans.id })
      .from(loans)
      .innerJoin(borrowers, eq(borrowers.id, loans.borrowerId))
      .where(
        and(eq(borrowers.userId, input.userId), eq(loans.status, "active")),
      )
      .orderBy(asc(loans.createdAt))
      .limit(1);
    let toInstallment = 0;
    if (active) {
      const loan = await lockActiveLoan(tx, active.id);
      const share = Math.floor((input.amount * QRIS_INSTALLMENT_BPS) / 10_000);
      toInstallment = await applyPayment(
        tx,
        loan,
        share,
        "qris_split",
        input.nowMs,
      );
    }
    const toBalance = input.amount - toInstallment;
    await moveNeobank(
      tx,
      input.userId,
      "qris_sale",
      input.amount,
      active?.id ?? null,
      "Penjualan QRIS",
    );
    if (toInstallment > 0) {
      await tx.insert(neobankTransactions).values({
        userId: input.userId,
        kind: "installment",
        amount: -toInstallment,
        loanId: active?.id ?? null,
        note: "Potongan otomatis 10% QRIS",
      });
    }
    return { toBalance, toInstallment };
  });
}

// ---------------------------------------------------------------- escalation

/**
 * The new term of a 3R action, in the unit of the repayment it ends up with: whole months for a
 * monthly loan, days for a bullet one.
 */
export interface NewTerm {
  termMonths?: number | undefined;
  tenorDays?: number | undefined;
}

export type LoanAction =
  | { kind: "reminder"; note?: string }
  | { kind: "field_visit"; note: string }
  | ({ kind: "reschedule"; note: string } & NewTerm)
  | { kind: "recondition"; note: string; waiveInstallments: number }
  | ({
      kind: "restructure";
      note: string;
      repayment: Repayment;
    } & NewTerm)
  | { kind: "default"; note: string };

/** Minimum escalation level per action (PRD §7.2). */
const MIN_LEVEL: Record<LoanAction["kind"], number> = {
  reminder: 1,
  field_visit: 2,
  reschedule: 3,
  recondition: 3,
  restructure: 3,
  default: 4,
};

/**
 * One step of the default-resolution protocol on an overdue loan. 3R actions
 * replace the unpaid installments with a new plan from today on the remaining
 * principal; default writes the loan off, the koperasi's junior capital
 * covers the Senior Pool's shortfall first (§5.3), and the borrower is
 * blacklisted.
 */
export async function loanAction(
  db: Db,
  input: {
    loanId: string;
    actorUserId: string;
    role: string;
    action: LoanAction;
    nowMs: number;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const loan = await lockActiveLoan(tx, input.loanId);
    const rows = await dueInstallments(tx, loan.id);
    const today = isoDay(input.nowMs);
    const level = escalationLevel(daysPastDue(rows, today));
    const { action } = input;
    if (level < MIN_LEVEL[action.kind]) {
      throw new ApiError(409, "ESCALATION_LEVEL_TOO_LOW");
    }
    if (action.kind === "default" && input.role !== "koperasi_manager") {
      throw new ApiError(404, "NOT_FOUND");
    }

    if (
      action.kind === "reschedule" ||
      action.kind === "recondition" ||
      action.kind === "restructure"
    ) {
      const remainingPrincipal = rows.reduce(
        (total, row) =>
          total + row.principal - Math.max(0, row.paid - row.interest),
        0,
      );
      const lastDue = rows.at(-1)?.dueDate ?? today;
      const repayment =
        action.kind === "restructure"
          ? action.repayment
          : (loan.repayment as Repayment);
      // Whole months for a monthly plan, days for a bullet one. A recondition keeps what is left.
      let termMonths: number | undefined;
      let tenorDays: number;
      if (action.kind === "recondition") {
        const left = Math.max(7, daysBetweenIso(today, lastDue));
        if (repayment === "monthly") {
          termMonths = Math.min(
            LOAN_MONTHS.max,
            Math.max(LOAN_MONTHS.min, Math.ceil(left / DAYS_PER_MONTH)),
          );
          tenorDays = termMonths * DAYS_PER_MONTH;
        } else {
          tenorDays = left;
        }
      } else if (repayment === "monthly") {
        if (action.termMonths === undefined) {
          throw new ApiError(422, "TERM_UNIT_MISMATCH");
        }
        termMonths = action.termMonths;
        tenorDays = termMonths * DAYS_PER_MONTH;
      } else {
        if (action.tenorDays === undefined) {
          throw new ApiError(422, "TERM_UNIT_MISMATCH");
        }
        tenorDays = action.tenorDays;
      }
      const plan = planOf({
        principal: remainingPrincipal,
        aprBps: loan.aprBps,
        tenorDays,
        repayment,
        startDate: today,
        ...(action.kind === "recondition"
          ? { waiveInterestFirst: action.waiveInstallments }
          : {}),
      });
      for (const row of rows) {
        await tx
          .update(loanInstallments)
          .set({ status: "superseded" })
          .where(eq(loanInstallments.id, row.id));
      }
      const [last] = await tx
        .select({ max: sql<number>`coalesce(max(${loanInstallments.seq}), 0)` })
        .from(loanInstallments)
        .where(eq(loanInstallments.loanId, loan.id));
      const base = Number(last?.max ?? 0);
      await tx.insert(loanInstallments).values(
        plan.map((row) => ({
          loanId: loan.id,
          seq: base + row.seq,
          dueDate: row.dueDate,
          principal: row.principal,
          interest: row.interest,
        })),
      );
      await tx
        .update(loans)
        .set({ repayment, tenorDays: loan.tenorDays + tenorDays })
        .where(eq(loans.id, loan.id));
      await event(tx, loan.id, action.kind, input.actorUserId, action.note, {
        // `tenorDays` is what the loan's own days grew by; `termMonths` the new monthly plan.
        tenorDays,
        ...(termMonths !== undefined ? { termMonths } : {}),
        repayment,
        remainingPrincipal,
        ...(action.kind === "recondition"
          ? { waiveInstallments: action.waiveInstallments }
          : {}),
      });
    } else if (action.kind === "default") {
      await lockKoperasiCapital(tx, loan.koperasiId);
      await lockSeniorPool(tx);
      const { senior: seniorPaid } = await paidSplit(tx, loan.id);
      const shortfall = Math.max(0, loan.seniorOwed - seniorPaid);
      const capital = await koperasiCapitalBalance(tx, loan.koperasiId);
      const covered = Math.min(shortfall, Math.max(0, capital));
      const principalLeft =
        loan.seniorAmount - Math.min(seniorPaid, loan.seniorAmount);
      if (covered > 0) {
        await tx.insert(koperasiCapital).values({
          koperasiId: loan.koperasiId,
          kind: "cover_loss",
          amount: -covered,
          loanId: loan.id,
          actorUserId: input.actorUserId,
        });
      }
      await tx.insert(seniorPoolLedger).values({
        kind: covered >= shortfall ? "loss_covered" : "loss",
        cash: covered,
        outstanding: -principalLeft,
        loanId: loan.id,
      });
      for (const row of rows) {
        await tx
          .update(loanInstallments)
          .set({ status: "superseded" })
          .where(eq(loanInstallments.id, row.id));
      }
      await tx
        .update(loans)
        .set({ status: "defaulted", closedAt: new Date(input.nowMs) })
        .where(eq(loans.id, loan.id));
      await tx
        .update(sftTokens)
        .set({ status: "defaulted" })
        .where(eq(sftTokens.loanId, loan.id));
      const [borrower] = await tx
        .select({ userId: borrowers.userId })
        .from(borrowers)
        .where(eq(borrowers.id, loan.borrowerId));
      if (borrower) {
        await tx
          .insert(blacklist)
          .values({
            userId: borrower.userId,
            loanId: loan.id,
            reason: action.note,
          })
          .onConflictDoNothing();
      }
      await event(tx, loan.id, "default", input.actorUserId, action.note, {
        seniorShortfall: shortfall,
        coveredByJunior: covered,
        seniorLoss: shortfall - covered,
        reportedTo: ["FDC AFPI", "Pusdafil OJK"],
      });
    } else {
      await event(
        tx,
        loan.id,
        action.kind,
        input.actorUserId,
        action.note ?? null,
        action.kind === "reminder" ? { channel: "WhatsApp (tiruan)" } : {},
      );
    }
    await audit(tx, {
      actorUserId: input.actorUserId,
      action: `loan.${action.kind}`,
      objectType: "loan",
      objectId: loan.id,
      meta: { level },
    });
  });
}

/** Demo only: moves a loan's schedule `days` into the past, to exercise escalation. */
export async function shiftLoanSchedule(
  db: Db,
  loanId: string,
  days: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(loanInstallments)
      .where(eq(loanInstallments.loanId, loanId));
    for (const row of rows) {
      await tx
        .update(loanInstallments)
        .set({ dueDate: addDaysIso(row.dueDate, -days) })
        .where(eq(loanInstallments.id, row.id));
    }
  });
}

// ---------------------------------------------------------------- views

export async function loanView(db: Db, loan: LoanRow, nowMs: number) {
  const [rows, payments, events, sft] = await Promise.all([
    db
      .select()
      .from(loanInstallments)
      .where(eq(loanInstallments.loanId, loan.id))
      .orderBy(asc(loanInstallments.seq)),
    db
      .select()
      .from(loanPayments)
      .where(eq(loanPayments.loanId, loan.id))
      .orderBy(asc(loanPayments.createdAt)),
    db
      .select()
      .from(loanEvents)
      .where(eq(loanEvents.loanId, loan.id))
      .orderBy(asc(loanEvents.createdAt)),
    db.select().from(sftTokens).where(eq(sftTokens.loanId, loan.id)),
  ]);
  const today = isoDay(nowMs);
  const paidTo = (part: "seniorPart" | "juniorPart") =>
    payments.reduce((total, row) => total + row[part], 0);
  // Payments live in loan_payments only; the history shows them among the events.
  const history = [
    ...events.map((row) => ({
      kind: row.kind,
      note: row.note,
      params: row.params as Record<string, unknown>,
      createdAt: row.createdAt,
    })),
    ...payments.map((row) => ({
      kind: "payment",
      note: null,
      params: {
        amount: row.amount,
        source: row.source,
        senior: row.seniorPart,
        junior: row.juniorPart,
      },
      createdAt: row.createdAt,
    })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const due = rows.filter((row) => row.status === "due");
  const dpd = loan.status === "active" ? daysPastDue(due, today) : 0;
  return {
    id: loan.id,
    applicationId: loan.applicationId,
    koperasiId: loan.koperasiId,
    segment: loan.segment,
    status: loan.status,
    grade: loan.grade,
    decisionMode: loan.decisionMode,
    decisionNote: loan.decisionNote,
    checks: loan.checks,
    requested: loan.requested,
    creditLine: loan.creditLine,
    principal: loan.principal,
    aprBps: loan.aprBps,
    tenorDays: loan.tenorDays,
    repayment: loan.repayment,
    tranches: {
      juniorBps: loan.juniorBps,
      junior: loan.juniorAmount,
      senior: loan.seniorAmount,
      seniorRateBps: loan.seniorRateBps,
      seniorOwed: loan.seniorOwed,
      seniorPaid: paidTo("seniorPart"),
      juniorPaid: paidTo("juniorPart"),
    },
    outstanding: due.reduce((total, row) => total + owedOn(row), 0),
    daysPastDue: dpd,
    escalationLevel: escalationLevel(dpd),
    disbursedAt: loan.disbursedAt?.toISOString() ?? null,
    closedAt: loan.closedAt?.toISOString() ?? null,
    installments: rows.map((row) => ({
      seq: row.seq,
      dueDate: row.dueDate,
      principal: row.principal,
      interest: row.interest,
      paid: row.paid,
      status: row.status,
    })),
    payments: payments.map((row) => ({
      amount: row.amount,
      source: row.source,
      senior: row.seniorPart,
      junior: row.juniorPart,
      createdAt: row.createdAt.toISOString(),
    })),
    events: history.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
    sft: sft[0]
      ? {
          tokenId: sft[0].tokenId,
          kind: sft[0].kind,
          slot: sft[0].slot,
          value: loan.principal,
          status: sft[0].status,
          allocations: [
            {
              holder: "junior",
              koperasiId: loan.koperasiId,
              value: loan.juniorAmount,
            },
            { holder: "senior_pool", value: loan.seniorAmount },
          ],
        }
      : null,
  };
}
