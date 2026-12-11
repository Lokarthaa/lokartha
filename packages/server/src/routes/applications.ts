import {
  DAYS_PER_MONTH,
  LOAN_MONTHS,
  SEGMENT_PARAMS,
  SEGMENTS,
} from "@lokartha/shared";
import { z } from "zod";
import {
  requireActiveBorrower,
  requireBorrowerOf,
  requireKoperasiRole,
  requireStaffOf,
} from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { Router } from "../router";
import {
  listForKoperasi,
  listForUser,
  submitApplication,
} from "../services/applications";

const MAX_AMOUNT = 1_000_000_000;
const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const CreateApplication = z
  .strictObject({
    koperasiId: z.uuid(),
    amount: z.number().int().min(1).max(MAX_AMOUNT),
    /** Whole months, one installment a month: the micro segment's way to ask for a term. */
    tenorMonths: z
      .number()
      .int()
      .min(LOAN_MONTHS.min)
      .max(LOAN_MONTHS.max)
      .optional(),
    /**
     * PRD tenor in days, bounded by the segment: whole months of 30 days for micro (90 to 1080),
     * 30 to 180 for small. Exactly one of `tenorMonths` and `tenorDays`.
     */
    tenorDays: z.number().int().min(14).max(1_080).optional(),
    segment: z.enum(SEGMENTS).optional(),
    purpose: z.string().trim().min(1).max(200),
  })
  .refine(
    (body) =>
      (body.tenorMonths === undefined) !== (body.tenorDays === undefined),
  )
  // A small (invoice) loan has one payment: its term is in days, never months.
  .refine(
    (body) =>
      body.tenorMonths === undefined || (body.segment ?? "micro") === "micro",
  )
  .refine((body) => {
    if (body.tenorDays === undefined) return true;
    const segment = body.segment ?? "micro";
    const params = SEGMENT_PARAMS[segment];
    return (
      body.tenorDays >= params.minTenorDays &&
      body.tenorDays <= params.maxTenorDays &&
      (segment !== "micro" || body.tenorDays % DAYS_PER_MONTH === 0)
    );
  });

interface ApplicationView {
  id: string;
  applicationRef: string;
  koperasiId: string;
  amount: number;
  tenorMonths: number;
  segment: string;
  tenorDays: number | null;
  purpose: string;
  applicationDate: string;
  status: string;
}

function view(row: ApplicationView): ApplicationView {
  return {
    id: row.id,
    applicationRef: row.applicationRef,
    koperasiId: row.koperasiId,
    amount: row.amount,
    tenorMonths: row.tenorMonths,
    segment: row.segment,
    tenorDays: row.tenorDays,
    purpose: row.purpose,
    applicationDate: row.applicationDate,
    status: row.status,
  };
}

/**
 * The months a body asks for. A term in days rounds up to whole 30-day months, and a small
 * (bullet) application, whose invoice term can be shorter than 3 months, is floored at the minimum.
 */
function tenorMonthsOf(
  months: number | undefined,
  days: number | undefined,
): number {
  if (months !== undefined) return months;
  return Math.max(LOAN_MONTHS.min, Math.ceil((days ?? 0) / DAYS_PER_MONTH));
}

/** Loan applications: created behind eKYC and consent, read by owner and staff. */
export function applicationRoutes(deps: {
  clock: Clock;
  config: ApiConfig;
}): Router {
  const { clock, config } = deps;
  return new Router()
    .post(
      "/applications",
      limitBody(),
      rateLimit({
        key: (c) => c.var.user.id,
        max: MAX_PER_MINUTE,
        windowMs: ONE_MINUTE_MS,
        clock,
      }),
      async (c) => {
        const { user, db } = c.var;
        const body = await parseBody(c, CreateApplication);
        const borrower = await requireActiveBorrower(c, body.koperasiId);
        const { tenorDays, segment, ...rest } = body;
        const created = await submitApplication(db, config, {
          userId: user.id,
          borrowerId: borrower.id,
          nowMs: clock.nowMs(),
          application: {
            ...rest,
            tenorMonths: tenorMonthsOf(rest.tenorMonths, tenorDays),
            ...(segment ? { segment } : {}),
            ...(tenorDays ? { tenorDays } : {}),
          },
        });
        return c.json(created, 201);
      },
    )
    .get("/applications/:id", limitBody(), async (c) => {
      const id = c.req.param("id");
      let application: ApplicationView;
      try {
        application = await requireBorrowerOf(c, id);
      } catch (error) {
        if (!(error instanceof NotFound)) throw error;
        application = await requireStaffOf(c, id, [
          "koperasi_officer",
          "koperasi_manager",
        ]);
      }
      return c.json(view(application));
    })
    .get("/applications", limitBody(), async (c) => {
      const raw = c.req.query("koperasiId");
      if (raw === undefined) {
        const rows = await listForUser(c.var.db, c.var.user.id);
        return c.json(rows.map(view));
      }
      // A malformed id is a 404 here, like any koperasi the caller lacks a role in.
      await requireKoperasiRole(c, raw, [
        "koperasi_officer",
        "koperasi_manager",
      ]);
      const rows = await listForKoperasi(c.var.db, raw);
      return c.json(rows.map(view));
    });
}
