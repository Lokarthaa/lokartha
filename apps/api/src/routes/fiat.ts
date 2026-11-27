import { MAX_DEPOSIT, MIN_DEPOSIT } from "@lokartha/shared";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireActiveBorrower, requireKoperasiRole } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { fiatAccounts, fiatLedger } from "../db/schema";
import { InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { recordDeposit, settleDeposit } from "../services/deposits";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
/** The most ledger rows `/fiat/me` returns, newest first. */
const LEDGER_PAGE = 100;

const Deposit = z.strictObject({
  amount: z.number().int().min(MIN_DEPOSIT).max(MAX_DEPOSIT),
  // The bank's reference, normalised: the same reference in another case or
  // with spaces around it is the same deposit.
  ref: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9-]{1,64}$/),
});
const Uuid = z.uuid();
const MeQuery = z.object({ koperasiId: z.uuid().optional() });

/**
 * The play-money Rupiah side: a borrower's own account and its ledger, and
 * the cash deposits to a koperasi's virtual account. A deposit is recorded by
 * the koperasi's manager and settled by an admin, whose settlement queues the
 * mint to the pool; the ledger moves only when that job is confirmed.
 */
export function fiatRoutes(deps: {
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
    .get("/fiat/me", limitBody(), limiter, async (c) => {
      const query = MeQuery.safeParse(c.req.query());
      if (!query.success) throw new InvalidRequest();
      const borrower = await requireActiveBorrower(c, query.data.koperasiId);
      const [account] = await c.var.db
        .select()
        .from(fiatAccounts)
        .where(eq(fiatAccounts.borrowerId, borrower.id));
      if (!account) return c.json({ balance: 0, ledger: [] });
      const ledger = await c.var.db
        .select({
          id: fiatLedger.id,
          kind: fiatLedger.kind,
          amount: fiatLedger.amount,
          balanceAfter: fiatLedger.balanceAfter,
          createdAt: fiatLedger.createdAt,
        })
        .from(fiatLedger)
        .where(eq(fiatLedger.accountId, account.id))
        .orderBy(desc(fiatLedger.createdAt))
        .limit(LEDGER_PAGE);
      return c.json({ balance: account.balance, ledger });
    })
    .post("/fiat/koperasi/:id/deposits", limitBody(), limiter, async (c) => {
      const membership = await requireKoperasiRole(c, c.req.param("id"), [
        "koperasi_manager",
      ]);
      const body = await parseBody(c, Deposit);
      const recorded = await recordDeposit(c.var.db, {
        koperasiId: membership.koperasiId,
        userId: c.var.user.id,
        amount: body.amount,
        ref: body.ref,
        at: new Date(clock.nowMs()),
      });
      return c.json(recorded, 201);
    })
    .post("/fiat/deposits/:id/settle", limitBody(), limiter, async (c) => {
      const id = c.req.param("id");
      if (!c.var.user.isAdmin || !Uuid.safeParse(id).success) {
        throw new NotFound();
      }
      const queued = await settleDeposit(c.var.db, {
        depositId: id,
        adminUserId: c.var.user.id,
        token: config.chain.deployments.mockIdrx,
      });
      return c.json(queued, 202);
    });
}
