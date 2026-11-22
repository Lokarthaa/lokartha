import { SEGMENT_PARAMS, SEGMENTS } from "@lokartha/shared";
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
    tenorWeeks: z.number().int().min(2).max(12).optional(),
    /** PRD tenor in days; the segment bounds it (micro 14–90, small 30–180). */
    tenorDays: z.number().int().min(14).max(180).optional(),
    segment: z.enum(SEGMENTS).optional(),
    purpose: z.string().trim().min(1).max(200),
  })
  .refine(
    (body) =>
      (body.tenorWeeks === undefined) !== (body.tenorDays === undefined),
  )
  .refine((body) => {
    if (body.tenorDays === undefined) return true;
    const params = SEGMENT_PARAMS[body.segment ?? "micro"];
    return (
      body.tenorDays >= params.minTenorDays &&
      body.tenorDays <= params.maxTenorDays
    );
  });

interface ApplicationView {
  id: string;
  applicationRef: string;
  koperasiId: string;
  amount: number;
  tenorWeeks: number;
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
    tenorWeeks: row.tenorWeeks,
    segment: row.segment,
    tenorDays: row.tenorDays,
    purpose: row.purpose,
    applicationDate: row.applicationDate,
    status: row.status,
  };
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
            tenorWeeks: rest.tenorWeeks ?? Math.ceil((tenorDays ?? 14) / 7),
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
