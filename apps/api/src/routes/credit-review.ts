import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { type ApplicationRow, requireOfficerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { borrowers } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { signCreditReview, viewCreditReview } from "../services/credit-review";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const MAX_TEXT = 2000;
const MIN_OVERRIDE_REASON = 20;

const SignReview = z.strictObject({
  note: z.string().trim().min(1).max(MAX_TEXT),
  overrideReason: z
    .string()
    .trim()
    .min(MIN_OVERRIDE_REASON)
    .max(MAX_TEXT)
    .optional(),
});

/**
 * The application, for an officer of its koperasi who is not its borrower:
 * an officer cannot review their own application (404, like any other
 * authorization failure).
 */
async function requireReviewerOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  const application = await requireOfficerOf(c, applicationId);
  const [borrower] = await c.var.db
    .select({ userId: borrowers.userId })
    .from(borrowers)
    .where(eq(borrowers.id, application.borrowerId));
  if (borrower?.userId === c.var.user.id) throw new NotFound();
  return application;
}

/**
 * The koperasi credit review: iDeb reports, observed loan debits and the DSR,
 * for an officer of the application's koperasi. This is the only place credit
 * data is read, and nothing here feeds the ICS score.
 */
export function creditReviewRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
}): Hono<AppEnv> {
  const { config, clock } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .get("/applications/:id/credit-review", limitBody(), limiter, async (c) => {
      const application = await requireReviewerOf(c, c.req.param("id"));
      const view = await viewCreditReview(
        c.var.db,
        config.columnKey,
        application,
        c.var.user.id,
      );
      return c.json(view);
    })
    .post(
      "/applications/:id/credit-review",
      limitBody(),
      limiter,
      async (c) => {
        const application = await requireReviewerOf(c, c.req.param("id"));
        const body = await parseBody(c, SignReview);
        const signed = await signCreditReview(
          c.var.db,
          config.columnKey,
          application,
          c.var.user.id,
          body,
          new Date(clock.nowMs()),
        );
        return c.json(signed, 201);
      },
    );
}
