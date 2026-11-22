import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireReviewerOf, requireStaffOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { limitBody, parseBody, rateLimit } from "../http";
import { MAX_REASON_LENGTH, MIN_REASON_LENGTH } from "../services/approvals";
import {
  createDecision,
  submitDecision,
  viewDecision,
} from "../services/decisions";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const MAX_OVERRIDE_REASON = 2000;

const Decide = z.strictObject({
  kind: z.literal("approve"),
  // Out-of-range values are the service's `DECISION_OUT_OF_BOUNDS`, not a malformed body.
  principal: z.number().int(),
  termWeeks: z.number().int(),
  reason: z.string().trim().min(MIN_REASON_LENGTH).max(MAX_REASON_LENGTH),
  overrideReason: z.string().trim().max(MAX_OVERRIDE_REASON).optional(),
});

/**
 * The officer's decision to approve (F-12): the API stores it with its own
 * salted commitment, hands the officer the typed data to sign, and queues the
 * pool's `approve` once every signature it needs is in (an officer's, and a
 * manager's above the single-approval limit; the manager signs through
 * `/approvals/Approve`).
 */
export function decisionRoutes(deps: {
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
  const contextOf = (
    c: Context<AppEnv>,
  ): Parameters<typeof createDecision>[0] => ({
    db: c.var.db,
    config,
    clock,
    client,
  });

  return new Hono<AppEnv>()
    .post("/applications/:id/decision", limitBody(), limiter, async (c) => {
      const application = await requireReviewerOf(c, c.req.param("id"));
      const body = await parseBody(c, Decide);
      const decided = await createDecision(contextOf(c), {
        application,
        officerUserId: c.var.user.id,
        principal: body.principal,
        termWeeks: body.termWeeks,
        reason: body.reason,
        overrideReason: body.overrideReason,
      });
      return c.json(decided, 201);
    })
    .get("/applications/:id/decision", limitBody(), limiter, async (c) => {
      const application = await requireStaffOf(c, c.req.param("id"), [
        "koperasi_officer",
        "koperasi_manager",
        "koperasi_supervisor",
      ]);
      return c.json(await viewDecision(c.var.db, application.id));
    })
    .post(
      "/applications/:id/decision/submit",
      limitBody(),
      limiter,
      async (c) => {
        const application = await requireReviewerOf(c, c.req.param("id"));
        const submitted = await submitDecision(contextOf(c), application.id);
        return c.json(submitted, 202);
      },
    );
}
