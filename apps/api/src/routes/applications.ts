import { MAX_WEEKS, MIN_WEEKS } from "@lokartha/shared";
import { Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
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
import {
  listForKoperasi,
  listForUser,
  submitApplication,
} from "../services/applications";

const MAX_AMOUNT = 1_000_000_000;
const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const CreateApplication = z.strictObject({
  koperasiId: z.uuid(),
  amount: z.number().int().min(1).max(MAX_AMOUNT),
  tenorWeeks: z.number().int().min(MIN_WEEKS).max(MAX_WEEKS),
  purpose: z.string().trim().min(1).max(200),
});

interface ApplicationView {
  id: string;
  applicationRef: string;
  koperasiId: string;
  amount: number;
  tenorWeeks: number;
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
    purpose: row.purpose,
    applicationDate: row.applicationDate,
    status: row.status,
  };
}

/** Loan applications: created behind eKYC and consent, read by owner and staff. */
export function applicationRoutes(deps: {
  clock: Clock;
  config: ApiConfig;
  client: PublicClient;
}): Hono<AppEnv> {
  const { clock, config, client } = deps;
  return new Hono<AppEnv>()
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
        const created = await submitApplication(
          { db, config, client },
          {
            userId: user.id,
            borrowerId: borrower.id,
            nowMs: clock.nowMs(),
            application: body,
          },
        );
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
