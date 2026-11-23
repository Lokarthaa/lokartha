import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireApproverOf, requireReviewerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  type ApprovalAction,
  type ApprovalContext,
  isApprovalAction,
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH,
  prepareApproval,
  verifyApproval,
} from "../services/approvals";
import {
  MAX_RESTRUCTURE_WEEKS,
  MAX_WRITE_DOWN,
  MIN_RESTRUCTURE_WEEKS,
} from "../services/loan-recovery";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const Prepare = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(MIN_REASON_LENGTH)
    .max(MAX_REASON_LENGTH)
    .optional(),
  // A restructure's new term, and a write-down's amount in Rupiah.
  newWeeks: z
    .number()
    .int()
    .min(MIN_RESTRUCTURE_WEEKS)
    .max(MAX_RESTRUCTURE_WEEKS)
    .optional(),
  amount: z.number().int().positive().max(MAX_WRITE_DOWN).optional(),
});
const Signed = z.strictObject({
  nonce: z.string().max(80),
  signature: z.string().max(200),
});

/** The action named in the path; an unknown one is a missing route. */
function actionOf(c: Context<AppEnv>): ApprovalAction {
  const name = c.req.param("action");
  if (name === undefined || !isApprovalAction(name)) throw new NotFound();
  return name;
}

/** An approve is signed by an officer and, above the limit, a manager; the rest by an officer. */
function requireSignerOf(
  c: Context<AppEnv>,
  action: ApprovalAction,
): ReturnType<typeof requireReviewerOf> {
  const id = c.req.param("id");
  if (id === undefined) throw new NotFound();
  return action === "Approve"
    ? requireApproverOf(c, id)
    : requireReviewerOf(c, id);
}

/**
 * The koperasi officer's approvals (start review, reject, reverify, cancel,
 * restructure, mark default, write down):
 * the API prepares what to sign, the officer's wallet signs it, and the
 * server checks the signature against the officer's bound wallet and role
 * before the pool call is queued.
 */
export function approvalRoutes(deps: {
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
  const contextOf = (c: Context<AppEnv>): ApprovalContext => ({
    db: c.var.db,
    config,
    clock,
    client,
  });

  return new Hono<AppEnv>()
    .post(
      "/applications/:id/approvals/:action/prepare",
      limitBody(),
      limiter,
      async (c) => {
        const action = actionOf(c);
        const application = await requireSignerOf(c, action);
        // The actions without a reason may send no body at all.
        const body =
          (await c.req.text()) === "" ? {} : await parseBody(c, Prepare);
        const prepared = await prepareApproval(contextOf(c), {
          applicationId: application.id,
          userId: c.var.user.id,
          action,
          ...("reason" in body && body.reason !== undefined
            ? { reason: body.reason }
            : {}),
          params: {
            ...("newWeeks" in body && body.newWeeks !== undefined
              ? { newWeeks: body.newWeeks }
              : {}),
            ...("amount" in body && body.amount !== undefined
              ? { amount: body.amount }
              : {}),
          },
        });
        return c.json(prepared);
      },
    )
    .post(
      "/applications/:id/approvals/:action",
      limitBody(),
      limiter,
      async (c) => {
        const action = actionOf(c);
        const application = await requireSignerOf(c, action);
        const body = await parseBody(c, Signed);
        const verified = await verifyApproval(contextOf(c), {
          applicationId: application.id,
          userId: c.var.user.id,
          action,
          nonce: body.nonce,
          signature: body.signature,
        });
        // An approve with a signer still missing has no job yet.
        return c.json(
          verified.jobId === null
            ? { pending: verified.pending }
            : { jobId: verified.jobId },
          202,
        );
      },
    );
}
