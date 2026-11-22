import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireBorrowerOf, requireKoperasiRole } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { applications, loanTerms } from "../db/schema";
import { limitBody, parseBody, rateLimit } from "../http";
import { confirmTerms, termsOf } from "../services/terms";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const ConfirmTerms = z.strictObject({
  agree: z.literal(true),
  askedForOtherFees: z.boolean(),
});

/**
 * The borrower's terms (F-13): what an approved loan costs and when it is
 * due, and the one answer they give before the loan is paid out. Agreeing
 * queues the pool's `confirmTerms`; the disbursement follows by itself.
 * Managers read the answers about other fees as a report, without names.
 */
export function termsRoutes(deps: {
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
    .get("/applications/:id/terms", limitBody(), limiter, async (c) => {
      const application = await requireBorrowerOf(c, c.req.param("id"));
      return c.json(
        await termsOf({ db: c.var.db, clock, client }, application),
      );
    })
    .post("/applications/:id/terms", limitBody(), limiter, async (c) => {
      const application = await requireBorrowerOf(c, c.req.param("id"));
      const body = await parseBody(c, ConfirmTerms);
      const queued = await confirmTerms(
        { db: c.var.db, config, clock, client },
        {
          application,
          userId: c.var.user.id,
          askedForOtherFees: body.askedForOtherFees,
        },
      );
      return c.json(queued, 202);
    })
    .get(
      "/koperasi/:id/reports/other-fees",
      limitBody(),
      limiter,
      async (c) => {
        const membership = await requireKoperasiRole(c, c.req.param("id"), [
          "koperasi_manager",
        ]);
        const rows = await c.var.db
          .select({
            applicationId: loanTerms.applicationId,
            askedForOtherFees: loanTerms.askedForOtherFees,
            confirmedAt: loanTerms.confirmedAt,
          })
          .from(loanTerms)
          .innerJoin(applications, eq(applications.id, loanTerms.applicationId))
          .where(
            and(
              eq(applications.koperasiId, membership.koperasiId),
              eq(loanTerms.askedForOtherFees, true),
            ),
          )
          .orderBy(asc(loanTerms.confirmedAt));
        return c.json({ reports: rows });
      },
    );
}
