import {
  BPS,
  firstLossThreshold,
  GRADE_APR_BPS,
  GRADE_LIMIT_BPS,
  GUARANTORS_MAX,
  GUARANTORS_MIN,
  IcsResultSchema,
  IDR_PER_USDC,
  LOAN_MONTHS,
  QRIS_INSTALLMENT_BPS,
  SEGMENT_PARAMS,
  SENIOR_RATE_BPS,
} from "@lokartha/shared";
import { and, desc, eq, inArray, sum } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import {
  type ApplicationRow,
  requireActiveBorrower,
  requireBorrowerOf,
  requireKoperasiRole,
  requireStaffOf,
} from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import {
  applications,
  blacklist,
  borrowers,
  businessLegal,
  creditScores,
  invoices,
  koperasi,
  koperasiCapital,
  loans,
  payoutAccounts,
  seniorPoolLedger,
  seniorPositions,
  xenditTransactions,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { type RateSource, usdcRateSource } from "../integrations/rates";
import {
  PAYOUT_BANKS,
  type PayoutBank,
  simulatePayment,
} from "../integrations/xendit";
import { type Context, Router } from "../router";
import {
  createLoanQris,
  decideLoan,
  ensureLoan,
  type FundingOptions,
  fundLoan,
  fundWaiting,
  koperasiCapitalBalance,
  type LoanRow,
  loanAction,
  loanView,
  moveKoperasiCapital,
  neobankTopUp,
  neobankView,
  payFromNeobank,
  qrisSale,
  seniorDeposit,
  seniorPoolState,
  seniorWithdraw,
  shiftLoanSchedule,
} from "../services/lending";
import { linkProofsEnabled } from "../services/source-link";

const STAFF = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const;
const OPERATORS = ["koperasi_officer", "koperasi_manager"] as const;
const MAX_RUPIAH = 1_000_000_000_000;
const Rupiah = z.number().int().min(1).max(MAX_RUPIAH);
const Uuid = z.uuid();
const Note = z.string().trim().min(1).max(2000);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const Decision = z.strictObject({
  decision: z.enum(["approve", "reject"]),
  note: Note,
  checks: z
    .strictObject({
      secondSourceVerified: z.boolean().optional(),
      guarantors: z
        .array(z.string().trim().min(1).max(120))
        .max(GUARANTORS_MAX)
        .optional(),
      resurvey: z.boolean().optional(),
    })
    .default({}),
});

/**
 * The new term of a 3R action: whole months for a monthly loan, days for a bullet one. Which of
 * the two the loan needs is checked against its repayment (422 `TERM_UNIT_MISMATCH`).
 */
const TERM = {
  termMonths: z
    .number()
    .int()
    .min(LOAN_MONTHS.min)
    .max(LOAN_MONTHS.max)
    .optional(),
  tenorDays: z.number().int().min(7).max(180).optional(),
};
const hasOneTerm = (body: { termMonths?: number; tenorDays?: number }) =>
  (body.termMonths === undefined) !== (body.tenorDays === undefined);
const TERM_ISSUE = { message: "give exactly one of termMonths and tenorDays" };

const Action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reminder"), note: Note.optional() }),
  z.strictObject({ kind: z.literal("field_visit"), note: Note }),
  z
    .strictObject({ kind: z.literal("reschedule"), note: Note, ...TERM })
    .refine(hasOneTerm, TERM_ISSUE),
  z.strictObject({
    kind: z.literal("recondition"),
    note: Note,
    waiveInstallments: z.number().int().min(1).max(8),
  }),
  z
    .strictObject({
      kind: z.literal("restructure"),
      note: Note,
      ...TERM,
      repayment: z.enum(["monthly", "bullet"]),
    })
    .refine(hasOneTerm, TERM_ISSUE),
  z.strictObject({ kind: z.literal("default"), note: Note }),
]);

const Invoice = z.strictObject({
  number: z.string().trim().min(1).max(64),
  offTaker: z.string().trim().min(1).max(160),
  amount: z
    .number()
    .int()
    .min(SEGMENT_PARAMS.small.minPrincipal)
    .max(Math.ceil((SEGMENT_PARAMS.small.maxPrincipal * BPS) / 7_000)),
  issueDate: z.iso.date(),
  dueDays: z.number().int().min(14).max(180),
});

const Legal = z.strictObject({
  koperasiId: z.uuid(),
  nib: z
    .string()
    .trim()
    .regex(/^\d{13}$/)
    .optional(),
  npwp: z
    .string()
    .trim()
    .regex(/^[\d.-]{15,20}$/)
    .optional(),
  memberNumber: z.string().trim().min(1).max(40).optional(),
  documents: z
    .array(
      z.strictObject({
        kind: z.enum(["nib", "npwp", "akta", "ktp_direktur"]),
        fileName: z.string().trim().min(1).max(200),
        sha256: Sha256,
      }),
    )
    .max(10)
    .default([]),
});

const Amount = z.strictObject({ amount: Rupiah });
const PayoutAccount = z.strictObject({
  koperasiId: z.uuid(),
  bank: z.enum(Object.keys(PAYOUT_BANKS) as [PayoutBank, ...PayoutBank[]]),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{7,17}$/),
  accountHolder: z.string().trim().min(2).max(120),
});
const UsdcAmount = z.strictObject({
  amountUsdc: z.number().positive().max(10_000_000),
});

async function loanOr404(c: Context<AppEnv>, id: string): Promise<LoanRow> {
  if (!Uuid.safeParse(id).success) throw new NotFound();
  const [loan] = await c.var.db.select().from(loans).where(eq(loans.id, id));
  if (!loan) throw new NotFound();
  return loan;
}

/** The loan for its borrower or staff of its koperasi; the caller's role ("borrower" or a staff role). */
async function viewerOf(
  c: Context<AppEnv>,
  loan: LoanRow,
): Promise<{ role: string }> {
  const [owner] = await c.var.db
    .select({ id: borrowers.id })
    .from(borrowers)
    .where(
      and(
        eq(borrowers.id, loan.borrowerId),
        eq(borrowers.userId, c.var.user.id),
      ),
    );
  if (owner) return { role: "borrower" };
  const membership = await requireKoperasiRole(c, loan.koperasiId, STAFF);
  return { role: membership.role };
}

async function scoreOf(c: Context<AppEnv>, application: ApplicationRow) {
  const [row] = await c.var.db
    .select({ result: creditScores.result })
    .from(creditScores)
    .where(eq(creditScores.applicationId, application.id));
  return row ? IcsResultSchema.parse(row.result) : null;
}

/** Owner or staff of the application's koperasi. */
async function readableApplication(
  c: Context<AppEnv>,
  id: string,
): Promise<ApplicationRow> {
  try {
    return await requireBorrowerOf(c, id);
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
    return requireStaffOf(c, id, STAFF);
  }
}

function demoOnly(c: Context<AppEnv>, enabled: boolean): void {
  if (!enabled) throw new NotFound();
  void c;
}

/**
 * Financing per PRD §4–§7: decision, tranche funding, SFT, the mock neobank,
 * repayment with the waterfall, the Senior Pool and default resolution.
 */
export function lendingRoutes(deps: {
  clock: Clock;
  config: ApiConfig;
  /** The live USDC/IDR rate; CoinGecko when left out. */
  rate?: RateSource;
}): Router {
  const { clock, config } = deps;
  const market = deps.rate ?? usdcRateSource(clock);
  // Shown on screen: the live rate, or the fixed one while CoinGecko cannot be reached.
  const shownRate = async (): Promise<number> =>
    market().then(
      (live) => live.idrPerUsdc,
      () => IDR_PER_USDC,
    );
  const { demoTools, integrations } = config;
  const funding: FundingOptions = {
    xendit: integrations.xendit
      ? {
          secretKey: integrations.xendit.secretKey,
          columnKey: config.columnKey,
        }
      : undefined,
  };
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 60,
    windowMs: 60_000,
    clock,
  });

  return (
    new Router()
      .get("/lending/params", async (c) =>
        c.json({
          segments: SEGMENT_PARAMS,
          gradeAprBps: GRADE_APR_BPS,
          gradeLimitBps: GRADE_LIMIT_BPS,
          seniorRateBps: SENIOR_RATE_BPS,
          idrPerUsdc: await shownRate(),
          qrisInstallmentBps: QRIS_INSTALLMENT_BPS,
          guarantors: { min: GUARANTORS_MIN, max: GUARANTORS_MAX },
          demoTools,
          demoIncome: config.demoIncome,
          integrations: {
            didit: integrations.didit !== null,
            xendit: integrations.xendit !== null,
            // The sources a Reclaim Builder provider is set up for.
            reclaim: Object.fromEntries(
              (["bank", "qris", "payroll", "ideb", "invoice"] as const).map(
                (kind) => [
                  kind,
                  Boolean(integrations.reclaim?.providers[kind]),
                ],
              ),
            ),
          },
          // Where the borrower gets the data links to paste.
          sourceSites:
            linkProofsEnabled(config) && config.reclaim
              ? {
                  bank: `${config.reclaim.origin}/bank`,
                  qris: `${config.reclaim.origin}/qris`,
                  payroll: `${config.reclaim.origin}/hr`,
                  ideb: `${config.reclaim.origin}/ideb`,
                  invoice: `${config.reclaim.origin}/efaktur`,
                }
              : null,
          payoutBanks: Object.entries(PAYOUT_BANKS).map(([code, bank]) => ({
            code,
            name: bank.name,
          })),
        }),
      )

      // ------------------------------------------------ payout account (Xendit)
      .get("/me/payout-account", limitBody(), async (c) => {
        const borrower = await requireActiveBorrower(
          c,
          c.req.query("koperasiId"),
        );
        const [row] = await c.var.db
          .select()
          .from(payoutAccounts)
          .where(eq(payoutAccounts.borrowerId, borrower.id));
        return c.json(
          row
            ? {
                bank: row.bankCode,
                accountHolder: row.accountHolder,
                accountLast4: row.accountLast4,
              }
            : null,
        );
      })
      .post("/me/payout-account", limitBody(), async (c) => {
        const body = await parseBody(c, PayoutAccount);
        const borrower = await requireActiveBorrower(c, body.koperasiId);
        const values = {
          bankCode: body.bank,
          accountHolder: body.accountHolder,
          accountNumberEnc: encryptJson(config.columnKey, body.accountNumber),
          accountLast4: body.accountNumber.slice(-4),
          updatedAt: new Date(clock.nowMs()),
        };
        await c.var.db
          .insert(payoutAccounts)
          .values({ borrowerId: borrower.id, ...values })
          .onConflictDoUpdate({
            target: payoutAccounts.borrowerId,
            set: values,
          });
        // A loan waiting only for this account can go out now.
        await fundWaiting(
          c.var.db,
          clock.nowMs(),
          borrower.koperasiId,
          funding,
        );
        return c.json({ ok: true });
      })

      // ------------------------------------------------ borrower legality
      .get("/me/business-legal", limitBody(), async (c) => {
        const koperasiId = c.req.query("koperasiId") ?? "";
        if (!Uuid.safeParse(koperasiId).success) throw new NotFound();
        const [borrower] = await c.var.db
          .select({ id: borrowers.id })
          .from(borrowers)
          .where(
            and(
              eq(borrowers.userId, c.var.user.id),
              eq(borrowers.koperasiId, koperasiId),
            ),
          );
        if (!borrower) throw new NotFound();
        const [row] = await c.var.db
          .select()
          .from(businessLegal)
          .where(eq(businessLegal.borrowerId, borrower.id));
        return c.json({
          nib: row?.nib ?? null,
          npwp: row?.npwp ?? null,
          memberNumber: row?.memberNumber ?? null,
          documents: row?.documents ?? [],
        });
      })
      .post("/me/business-legal", limitBody(), async (c) => {
        const body = await parseBody(c, Legal);
        const [borrower] = await c.var.db
          .select({ id: borrowers.id })
          .from(borrowers)
          .where(
            and(
              eq(borrowers.userId, c.var.user.id),
              eq(borrowers.koperasiId, body.koperasiId),
            ),
          );
        if (!borrower) throw new NotFound();
        const values = {
          nib: body.nib ?? null,
          npwp: body.npwp ?? null,
          memberNumber: body.memberNumber ?? null,
          documents: body.documents,
          updatedAt: new Date(clock.nowMs()),
        };
        await c.var.db
          .insert(businessLegal)
          .values({ borrowerId: borrower.id, ...values })
          .onConflictDoUpdate({
            target: businessLegal.borrowerId,
            set: values,
          });
        return c.json({ ok: true });
      })

      // ------------------------------------------------ invoice (small segment)
      .post("/applications/:id/invoice", limitBody(), async (c) => {
        const application = await requireBorrowerOf(c, c.req.param("id"));
        if (application.segment !== "small") throw new InvalidSegment();
        const body = await parseBody(c, Invoice);
        const values = {
          number: body.number,
          offTaker: body.offTaker,
          amount: body.amount,
          issueDate: body.issueDate,
          dueDays: body.dueDays,
        };
        const [existing] = await c.var.db
          .select()
          .from(invoices)
          .where(eq(invoices.applicationId, application.id));
        if (existing?.verifiedAt) throw new ApiError(409, "INVOICE_VERIFIED");
        await c.var.db
          .insert(invoices)
          .values({ applicationId: application.id, ...values })
          .onConflictDoUpdate({ target: invoices.applicationId, set: values });
        return c.json({ ok: true }, 201);
      })
      /**
       * Mock zkTLS check of the invoice against the e-Faktur portal (PRD §6.2
       * step 2). A real Reclaim proof replaces this; for the demo, a recorded
       * invoice is accepted as verified.
       */
      .post("/applications/:id/invoice/verify", limitBody(), async (c) => {
        const application = await requireBorrowerOf(c, c.req.param("id"));
        const [invoice] = await c.var.db
          .select()
          .from(invoices)
          .where(eq(invoices.applicationId, application.id));
        if (!invoice) throw new ApiError(409, "INVOICE_REQUIRED");
        if (!invoice.verifiedAt) {
          await c.var.db
            .update(invoices)
            .set({ verifiedAt: new Date(clock.nowMs()) })
            .where(eq(invoices.applicationId, application.id));
        }
        const score = await scoreOf(c, application);
        if (score) {
          const loan = await ensureLoan(
            c.var.db,
            application,
            score,
            c.var.user.id,
          );
          if (loan?.status === "awaiting_funding") {
            await fundLoan(
              c.var.db,
              loan.id,
              clock.nowMs(),
              c.var.user.id,
              funding,
            );
          }
        }
        return c.json({ verified: true });
      })

      // ------------------------------------------------ financing of an application
      .get("/applications/:id/financing", limitBody(), async (c) => {
        const application = await readableApplication(c, c.req.param("id"));
        const [invoice] = await c.var.db
          .select()
          .from(invoices)
          .where(eq(invoices.applicationId, application.id));
        let [loan] = await c.var.db
          .select()
          .from(loans)
          .where(eq(loans.applicationId, application.id));
        if (!loan) {
          const score = await scoreOf(c, application);
          if (score) {
            loan =
              (await ensureLoan(c.var.db, application, score, c.var.user.id)) ??
              undefined;
            if (loan?.status === "awaiting_funding") {
              await fundLoan(c.var.db, loan.id, clock.nowMs(), null, funding);
              [loan] = await c.var.db
                .select()
                .from(loans)
                .where(eq(loans.id, loan.id));
            }
          }
        }
        return c.json({
          applicationId: application.id,
          segment: application.segment,
          invoice: invoice
            ? {
                number: invoice.number,
                offTaker: invoice.offTaker,
                amount: invoice.amount,
                issueDate: invoice.issueDate,
                dueDays: invoice.dueDays,
                verified: invoice.verifiedAt !== null,
              }
            : null,
          loan: loan ? await loanView(c.var.db, loan, clock.nowMs()) : null,
        });
      })

      // ------------------------------------------------ borrower loans
      .get("/me/loans", limitBody(), async (c) => {
        const rows = await c.var.db
          .select({ loan: loans })
          .from(loans)
          .innerJoin(borrowers, eq(borrowers.id, loans.borrowerId))
          .where(eq(borrowers.userId, c.var.user.id))
          .orderBy(desc(loans.createdAt));
        const views = [];
        for (const { loan } of rows) {
          views.push(await loanView(c.var.db, loan, clock.nowMs()));
        }
        return c.json(views);
      })
      .get("/loans/:id", limitBody(), async (c) => {
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        return c.json({
          ...(await loanView(c.var.db, loan, clock.nowMs())),
          viewerRole: role,
        });
      })
      .post("/loans/:id/payments", limitBody(), limiter, async (c) => {
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        if (role !== "borrower") throw new NotFound();
        const { amount } = await parseBody(c, Amount);
        const applied = await payFromNeobank(c.var.db, {
          loanId: loan.id,
          userId: c.var.user.id,
          amount,
          nowMs: clock.nowMs(),
        });
        return c.json({ applied }, 201);
      })

      // ------------------------------------------------ koperasi
      .post("/loans/:id/qris", limitBody(), limiter, async (c) => {
        const xendit = integrations.xendit;
        if (!xendit) throw new ApiError(409, "PAYMENT_PROVIDER_DISABLED");
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        if (role !== "borrower") throw new NotFound();
        if (loan.status !== "active")
          throw new ApiError(409, "LOAN_NOT_ACTIVE");
        const { amount } = await parseBody(c, Amount);
        return c.json(
          await createLoanQris(c.var.db, xendit.secretKey, {
            loanId: loan.id,
            amount,
            nowMs: clock.nowMs(),
          }),
          201,
        );
      })
      .post("/demo/qris/:reference/simulate", limitBody(), async (c) => {
        demoOnly(c, demoTools);
        const xendit = integrations.xendit;
        if (!xendit) throw new NotFound();
        const [row] = await c.var.db
          .select()
          .from(xenditTransactions)
          .where(eq(xenditTransactions.referenceId, c.req.param("reference")));
        if (!row?.xenditId || row.kind !== "qris") throw new NotFound();
        const loan = await loanOr404(c, row.loanId);
        await viewerOf(c, loan);
        await simulatePayment(xendit.secretKey, row.xenditId, row.amount);
        return c.json({ ok: true });
      })
      .post("/loans/:id/decision", limitBody(), async (c) => {
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        if (role !== "koperasi_officer") throw new NotFound();
        const body = await parseBody(c, Decision);
        await decideLoan(c.var.db, {
          loanId: loan.id,
          officerUserId: c.var.user.id,
          decision: body.decision,
          note: body.note,
          checks: body.checks,
        });
        const result =
          body.decision === "approve"
            ? await fundLoan(
                c.var.db,
                loan.id,
                clock.nowMs(),
                c.var.user.id,
                funding,
              )
            : null;
        return c.json({ funding: result });
      })
      .post("/loans/:id/fund", limitBody(), async (c) => {
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        if (!(OPERATORS as readonly string[]).includes(role)) {
          throw new NotFound();
        }
        return c.json(
          await fundLoan(
            c.var.db,
            loan.id,
            clock.nowMs(),
            c.var.user.id,
            funding,
          ),
        );
      })
      .post("/loans/:id/actions", limitBody(), async (c) => {
        const loan = await loanOr404(c, c.req.param("id"));
        const { role } = await viewerOf(c, loan);
        if (!(OPERATORS as readonly string[]).includes(role)) {
          throw new NotFound();
        }
        const action = await parseBody(c, Action);
        await loanAction(c.var.db, {
          loanId: loan.id,
          actorUserId: c.var.user.id,
          role,
          action,
          nowMs: clock.nowMs(),
        });
        return c.json({ ok: true }, 201);
      })
      .get("/koperasi/:id/loans", limitBody(), async (c) => {
        const koperasiId = c.req.param("id");
        await requireKoperasiRole(c, koperasiId, STAFF);
        const rows = await c.var.db
          .select({
            loan: loans,
            applicationRef: applications.applicationRef,
            businessName: borrowers.businessName,
          })
          .from(loans)
          .innerJoin(applications, eq(applications.id, loans.applicationId))
          .innerJoin(borrowers, eq(borrowers.id, loans.borrowerId))
          .where(eq(loans.koperasiId, koperasiId))
          .orderBy(desc(loans.createdAt))
          .limit(200);
        const views = [];
        for (const row of rows) {
          const view = await loanView(c.var.db, row.loan, clock.nowMs());
          views.push({
            id: view.id,
            applicationId: view.applicationId,
            applicationRef: row.applicationRef,
            businessName: row.businessName,
            segment: view.segment,
            status: view.status,
            grade: view.grade,
            decisionMode: view.decisionMode,
            principal: view.principal,
            outstanding: view.outstanding,
            daysPastDue: view.daysPastDue,
            escalationLevel: view.escalationLevel,
            createdAt: row.loan.createdAt.toISOString(),
          });
        }
        return c.json(views);
      })
      .get("/koperasi/:id/capital", limitBody(), async (c) => {
        const koperasiId = c.req.param("id");
        await requireKoperasiRole(c, koperasiId, STAFF);
        const balance = await koperasiCapitalBalance(c.var.db, koperasiId);
        const byKind = await c.var.db
          .select({
            kind: koperasiCapital.kind,
            total: sum(koperasiCapital.amount),
          })
          .from(koperasiCapital)
          .where(eq(koperasiCapital.koperasiId, koperasiId))
          .groupBy(koperasiCapital.kind);
        const totals = Object.fromEntries(
          byKind.map((row) => [row.kind, Number(row.total ?? 0)]),
        );
        const [deployed] = await c.var.db
          .select({ total: sum(loans.juniorAmount) })
          .from(loans)
          .where(
            and(eq(loans.koperasiId, koperasiId), eq(loans.status, "active")),
          );
        return c.json({
          balance,
          deployed: Number(deployed?.total ?? 0),
          totals,
        });
      })
      .post("/koperasi/:id/capital/:kind", limitBody(), async (c) => {
        const koperasiId = c.req.param("id");
        const kind = c.req.param("kind");
        if (kind !== "deposit" && kind !== "withdraw") throw new NotFound();
        await requireKoperasiRole(c, koperasiId, ["koperasi_manager"]);
        const { amount } = await parseBody(c, Amount);
        const balance = await moveKoperasiCapital(c.var.db, {
          koperasiId,
          actorUserId: c.var.user.id,
          kind,
          amount,
        });
        if (kind === "deposit")
          await fundWaiting(c.var.db, clock.nowMs(), koperasiId, funding);
        return c.json({ balance });
      })

      // ------------------------------------------------ neobank
      .get("/neobank", limitBody(), async (c) =>
        c.json(await neobankView(c.var.db, c.var.user.id)),
      )
      .post("/neobank/qris-sale", limitBody(), limiter, async (c) => {
        const { amount } = await parseBody(c, Amount);
        return c.json(
          await qrisSale(c.var.db, {
            userId: c.var.user.id,
            amount,
            nowMs: clock.nowMs(),
          }),
          201,
        );
      })
      .post("/neobank/topup", limitBody(), limiter, async (c) => {
        const { amount } = await parseBody(c, Amount);
        await neobankTopUp(c.var.db, c.var.user.id, amount);
        return c.json({ ok: true }, 201);
      })

      // ------------------------------------------------ senior pool
      .get("/senior-pool", limitBody(), async (c) => {
        const { db } = c.var;
        const state = await seniorPoolState(db);
        const [position] = await db
          .select()
          .from(seniorPositions)
          .where(eq(seniorPositions.userId, c.var.user.id));
        const moved = await db
          .select({
            kind: seniorPoolLedger.kind,
            total: sum(seniorPoolLedger.cash),
          })
          .from(seniorPoolLedger)
          .where(
            and(
              eq(seniorPoolLedger.userId, c.var.user.id),
              inArray(seniorPoolLedger.kind, ["deposit", "withdraw"]),
            ),
          )
          .groupBy(seniorPoolLedger.kind);
        const active = await db
          .select({
            principal: loans.principal,
            senior: loans.seniorAmount,
            junior: loans.juniorAmount,
            aprBps: loans.aprBps,
            segment: loans.segment,
            koperasiId: loans.koperasiId,
          })
          .from(loans)
          .where(eq(loans.status, "active"));
        const total = active.reduce((s, row) => s + row.principal, 0);
        const senior = active.reduce((s, row) => s + row.senior, 0);
        const weightedApr =
          total === 0
            ? 0
            : active.reduce((s, row) => s + row.aprBps * row.principal, 0) /
              total;
        const closed = await db
          .select({ status: loans.status, total: sum(loans.principal) })
          .from(loans)
          .where(inArray(loans.status, ["repaid", "defaulted"]))
          .groupBy(loans.status);
        const [losses] = await db
          .select({ total: sum(seniorPoolLedger.cash) })
          .from(seniorPoolLedger)
          .where(inArray(seniorPoolLedger.kind, ["loss", "loss_covered"]));
        const sharePrice =
          state.totalShares === 0 ? 1 : state.nav / state.totalShares;
        const value = position ? Math.floor(position.shares * sharePrice) : 0;
        const koperasiCount = new Set(active.map((row) => row.koperasiId)).size;
        return c.json({
          seniorRateBps: SENIOR_RATE_BPS,
          idrPerUsdc: await shownRate(),
          cash: state.cash,
          outstanding: state.outstanding,
          nav: state.nav,
          sharePrice,
          activeLoans: active.length,
          koperasiCount,
          portfolio: {
            total,
            senior,
            junior: total - senior,
            weightedAprBps: Math.round(weightedApr),
            firstLossThreshold: firstLossThreshold({
              total,
              senior,
              seniorRateBps: SENIOR_RATE_BPS,
              borrowerRateBps: weightedApr,
            }),
          },
          closed: Object.fromEntries(
            closed.map((row) => [row.status, Number(row.total ?? 0)]),
          ),
          recoveredFromJunior: Number(losses?.total ?? 0),
          position: {
            shares: position?.shares ?? 0,
            // The ledger signs withdrawals negative.
            deposited: Number(
              moved.find((r) => r.kind === "deposit")?.total ?? 0,
            ),
            withdrawn: -Number(
              moved.find((r) => r.kind === "withdraw")?.total ?? 0,
            ),
            value,
          },
        });
      })
      .post("/senior-pool/:kind", limitBody(), limiter, async (c) => {
        const kind = c.req.param("kind");
        if (kind !== "deposit" && kind !== "withdraw") throw new NotFound();
        const { amountUsdc } = await parseBody(c, UsdcAmount);
        // Money moves at the live rate only: no CoinGecko answer, no deposit or withdrawal.
        const { idrPerUsdc } = await market();
        const amount = Math.round(amountUsdc * idrPerUsdc);
        if (kind === "deposit") {
          await seniorDeposit(c.var.db, c.var.user.id, amount);
          await fundWaiting(c.var.db, clock.nowMs(), undefined, funding);
        } else {
          await seniorWithdraw(c.var.db, c.var.user.id, amount);
        }
        return c.json({ amount }, 201);
      })

      // ------------------------------------------------ demo tools
      .post("/demo/loans/:id/shift", limitBody(), async (c) => {
        demoOnly(c, demoTools);
        const loan = await loanOr404(c, c.req.param("id"));
        await viewerOf(c, loan);
        const { days } = await parseBody(
          c,
          z.strictObject({ days: z.number().int().min(1).max(120) }),
        );
        await shiftLoanSchedule(c.var.db, loan.id, days);
        return c.json({ ok: true });
      })
      .get("/koperasi/:id/blacklist", limitBody(), async (c) => {
        const koperasiId = c.req.param("id");
        await requireKoperasiRole(c, koperasiId, STAFF);
        const rows = await c.var.db
          .select({
            reason: blacklist.reason,
            reportedAt: blacklist.reportedAt,
            businessName: borrowers.businessName,
          })
          .from(blacklist)
          .innerJoin(loans, eq(loans.id, blacklist.loanId))
          .innerJoin(borrowers, eq(borrowers.id, loans.borrowerId))
          .where(eq(loans.koperasiId, koperasiId));
        return c.json(
          rows.map((row) => ({
            ...row,
            reportedAt: row.reportedAt.toISOString(),
          })),
        );
      })
      .get("/koperasi/:id/summary", limitBody(), async (c) => {
        const koperasiId = c.req.param("id");
        await requireKoperasiRole(c, koperasiId, STAFF);
        const [row] = await c.var.db
          .select({ name: koperasi.name, slug: koperasi.slug })
          .from(koperasi)
          .where(eq(koperasi.id, koperasiId));
        if (!row) throw new NotFound();
        return c.json(row);
      })
  );
}

class InvalidSegment extends ApiError {
  constructor() {
    super(409, "WRONG_SEGMENT");
  }
}
