import { fromUnits, koperasiPoolAbi, UNITS_PER_RUPIAH } from "@lokartha/shared";
import { desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { getAddress, type PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import {
  type ApplicationRow,
  requireBorrowerOf,
  requireStaffOf,
  STAFF_ROLES,
} from "../auth/guards";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import {
  COLLECTION_STAGES,
  collectionCases,
  koperasi,
  REPAYMENT_SOURCES,
  REPAYMENT_STATUSES,
  relayerJobs,
  repayments,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  MAX_REPAYMENT,
  MIN_REPAYMENT,
  repaymentOf,
  requestPayment,
} from "../services/repayments";
import { DAY_MS } from "../util/time";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const Payment = z.strictObject({
  amount: z.number().int().min(MIN_REPAYMENT).max(MAX_REPAYMENT),
});
const Uuid = z.uuid();

/** The application statuses of a loan that has been paid out. */
const DISBURSED = [
  "active",
  "repaid",
  "restructured",
  "defaulted",
  "written_off",
] as const;

/** The pool's `LoanStatus` of a disbursed loan, by its value on chain. */
const CHAIN_STATUS_NAMES: Readonly<Record<number, ChainLoanStatus>> = {
  6: "Active",
  7: "Restructured",
  8: "Repaid",
  9: "Defaulted",
  10: "WrittenOff",
};
const CHAIN_LOAN_STATUSES = [
  "Active",
  "Restructured",
  "Repaid",
  "Defaulted",
  "WrittenOff",
] as const;
type ChainLoanStatus = (typeof CHAIN_LOAN_STATUSES)[number];

const rupiah = z.number().int().nonnegative();
const units = z.string().regex(/^\d+$/);

/**
 * What `GET /loans/:applicationId` returns: the loan as the pool holds it, in
 * Rupiah, with the payments on record and the stage of its collection case.
 *
 * `paid`, `principal`, `totalDue`, `weeklyInstallment` and `writtenDown` are
 * whole Rupiah on chain. The principal repaid is a pro rata share and can fall
 * between two Rupiah, so it and what remains of the principal are floored to
 * Rupiah and also given exactly, in token units (100 per Rupiah), as strings.
 * `remainingPrincipal` is that floor, which makes it the largest whole-Rupiah
 * write-down the contract accepts; the sub-Rupiah remainder stays on the loan.
 *
 * A payment whose mint the chain reverted shows as `rejected` here even when
 * its row has not been marked yet, and counts for nothing in `remainingDue`.
 */
export const LoanReadSchema = z.strictObject({
  applicationId: Uuid,
  status: z.enum(CHAIN_LOAN_STATUSES),
  principal: rupiah,
  totalDue: rupiah,
  paid: rupiah,
  weeklyInstallment: rupiah,
  /** ISO 8601. */
  scheduleStart: z.iso.datetime(),
  scheduleWeeks: z.number().int().positive(),
  daysPastDue: z.number().int().nonnegative(),
  restructureCount: z.number().int().nonnegative(),
  principalRepaid: rupiah,
  principalRepaidUnits: units,
  writtenDown: rupiah,
  remainingPrincipal: rupiah,
  remainingPrincipalUnits: units,
  /** What the loan still owes, less what the payments on their way will pay. */
  remainingDue: rupiah,
  /** Every payment on record, newest first. */
  payments: z.array(
    z.strictObject({
      id: Uuid,
      source: z.enum(REPAYMENT_SOURCES),
      amount: rupiah,
      status: z.enum(REPAYMENT_STATUSES),
      /** The simulated day (UTC date), for a QRIS split only. */
      simDay: z.iso.date().optional(),
      createdAt: z.iso.datetime(),
    }),
  ),
  /** Null until the loan has a collection case. */
  collectionStage: z.enum(COLLECTION_STAGES).nullable(),
});
export type LoanRead = z.infer<typeof LoanReadSchema>;

const floorRupiah = (u: bigint): number => Number(u / UNITS_PER_RUPIAH);
/** The UTC date `YYYY-MM-DD` of a day count since the epoch. */
const isoDate = (days: number): string =>
  new Date(days * DAY_MS).toISOString().slice(0, 10);

/** The borrower who owns the application, or active staff of its koperasi. */
async function requireReaderOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  try {
    return await requireBorrowerOf(c, applicationId);
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
    return requireStaffOf(c, applicationId, STAFF_ROLES);
  }
}

/**
 * A borrower's own loan: paying an installment from their Rupiah account
 * (queued as a mint to the pool; the ledger moves when the chain confirms it)
 * and reading what became of a payment.
 */
export function loanRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .post("/loans/:applicationId/payments", limitBody(), limiter, async (c) => {
      const application = await requireBorrowerOf(
        c,
        c.req.param("applicationId"),
      );
      const body = await parseBody(c, Payment);
      const queued = await requestPayment(
        {
          db: c.var.db,
          client,
          token: config.chain.deployments.mockIdrx,
        },
        { application, userId: c.var.user.id, amount: body.amount },
      );
      return c.json(queued, 202);
    })
    .get("/loans/:applicationId", limitBody(), limiter, async (c) => {
      const application = await requireReaderOf(
        c,
        c.req.param("applicationId"),
      );
      return c.json(await readLoan(c.var.db, client, application));
    })
    .get(
      "/loans/:applicationId/payments/:repaymentId",
      limitBody(),
      limiter,
      async (c) => {
        const application = await requireBorrowerOf(
          c,
          c.req.param("applicationId"),
        );
        const repaymentId = c.req.param("repaymentId");
        if (!Uuid.safeParse(repaymentId).success) throw new NotFound();
        return c.json(await repaymentOf(c.var.db, application, repaymentId));
      },
    );
}

/** The loan of a disbursed application: the chain's figures, the payments and the case. */
async function readLoan(
  db: Db,
  client: PublicClient,
  application: ApplicationRow,
): Promise<LoanRead> {
  if (!DISBURSED.some((status) => status === application.status)) {
    throw new ApiError(409, "INVALID_STATUS");
  }
  const [pool] = await db
    .select({ address: koperasi.poolAddress })
    .from(koperasi)
    .where(eq(koperasi.id, application.koperasiId));
  if (!pool?.address) throw new ApiError(409, "POOL_NOT_READY");
  const address = getAddress(pool.address);
  const loanId = loanIdOf(application.applicationRef);

  // What is on its way is read before the chain: a payment that confirms in
  // between is then counted as paid twice (the loan shows less due), never
  // missed (the loan shows more due than it owes).
  const rows = await db
    .select({
      id: repayments.id,
      source: repayments.source,
      amount: repayments.amount,
      status: repayments.status,
      jobStatus: relayerJobs.status,
      simDay: repayments.simDay,
      createdAt: repayments.createdAt,
    })
    .from(repayments)
    .leftJoin(relayerJobs, eq(relayerJobs.id, repayments.relayerJobId))
    .where(eq(repayments.applicationId, application.id))
    .orderBy(desc(repayments.createdAt), desc(repayments.id));
  // The chain refused a payment whose job reverted, whether or not the row is
  // marked yet (it is, the next time the borrower asks for a payment).
  const payments = rows.map(({ jobStatus, ...row }) => ({
    ...row,
    status:
      row.status === "minting" && jobStatus === "reverted"
        ? "rejected"
        : row.status,
  }));
  const onItsWay = payments
    .filter((payment) => payment.status === "minting")
    .reduce((sum, payment) => sum + payment.amount, 0);
  const [stage] = await db
    .select({ stage: collectionCases.stage })
    .from(collectionCases)
    .where(eq(collectionCases.applicationId, application.id));
  const loan = await client.readContract({
    address,
    abi: koperasiPoolAbi,
    functionName: "getLoan",
    args: [loanId],
  });
  const dpd = await client.readContract({
    address,
    abi: koperasiPoolAbi,
    functionName: "daysPastDue",
    args: [loanId],
  });
  const status = CHAIN_STATUS_NAMES[loan.status];
  if (!status) throw new ApiError(409, "INVALID_STATUS");
  const remaining = loan.principal - loan.principalRepaid - loan.writtenDown;

  return LoanReadSchema.parse({
    applicationId: application.id,
    status,
    principal: fromUnits(loan.principal),
    totalDue: fromUnits(loan.totalDue),
    paid: fromUnits(loan.paid),
    weeklyInstallment: fromUnits(loan.weeklyInstallment),
    scheduleStart: new Date(Number(loan.scheduleStart) * 1000).toISOString(),
    scheduleWeeks: loan.scheduleWeeks,
    daysPastDue: Number(dpd),
    restructureCount: loan.restructureCount,
    principalRepaid: floorRupiah(loan.principalRepaid),
    principalRepaidUnits: loan.principalRepaid.toString(),
    writtenDown: fromUnits(loan.writtenDown),
    remainingPrincipal: floorRupiah(remaining),
    remainingPrincipalUnits: remaining.toString(),
    // The payments still on their way can be on chain already: never below zero.
    remainingDue: Math.max(0, fromUnits(loan.totalDue - loan.paid) - onItsWay),
    payments: payments.map(({ createdAt, simDay, ...payment }) => ({
      ...payment,
      ...(simDay === null ? {} : { simDay: isoDate(simDay) }),
      createdAt: createdAt.toISOString(),
    })),
    collectionStage: stage?.stage ?? null,
  });
}
