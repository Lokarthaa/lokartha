import { Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireBorrowerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  MAX_REPAYMENT,
  MIN_REPAYMENT,
  repaymentOf,
  requestPayment,
} from "../services/repayments";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const Payment = z.strictObject({
  amount: z.number().int().min(MIN_REPAYMENT).max(MAX_REPAYMENT),
});
const Uuid = z.uuid();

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
