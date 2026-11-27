import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireReviewerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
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
