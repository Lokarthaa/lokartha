import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { limitBody, parseBody, rateLimit } from "../http";
import { PAYOUT_BANKS, type PayoutBank } from "../integrations/xendit";
import { Router } from "../router";
import {
  MAX_TOPUP,
  MIN_TOPUP,
  requestWithdrawal,
  simulateTopup,
  startTopup,
  walletView,
} from "../services/wallet";

const Topup = z.strictObject({
  amount: z.number().int().min(MIN_TOPUP).max(MAX_TOPUP),
});

const Withdrawal = z.strictObject({
  amount: z.number().int().positive(),
  bank: z.string().trim().min(1).max(20),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{5,20}$/),
  accountHolder: z.string().trim().min(1).max(120),
});

/** Money in and out of a wallet (PRD §3.4): QRIS top-up and bank withdrawal. */
export const walletMoneyRoutes = ({
  clock,
  config,
}: {
  clock: Clock;
  config: ApiConfig;
}): Router => {
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 60,
    windowMs: 60_000,
    clock,
  });
  return new Router()
    .get("/wallet", async (c) =>
      c.json(await walletView(c.var.db, config, c.var.user.id)),
    )
    .post("/wallet/topups", limitBody(), limiter, async (c) => {
      const { amount } = await parseBody(c, Topup);
      return c.json(
        await startTopup(c.var.db, config, {
          userId: c.var.user.id,
          amount,
        }),
        201,
      );
    })
    .post("/wallet/topups/:id/simulate", limitBody(), limiter, async (c) => {
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return c.json({ error: "NOT_FOUND" }, 404);
      await simulateTopup(c.var.db, config, {
        userId: c.var.user.id,
        transferId: id.data,
      });
      return c.json({ ok: true });
    })
    .post("/wallet/withdrawals", limitBody(), limiter, async (c) => {
      const body = await parseBody(c, Withdrawal);
      if (!(body.bank in PAYOUT_BANKS)) {
        return c.json({ error: "INVALID_REQUEST" }, 400);
      }
      return c.json(
        await requestWithdrawal(c.var.db, config, {
          userId: c.var.user.id,
          amount: body.amount,
          bank: body.bank as PayoutBank,
          accountNumber: body.accountNumber,
          accountHolder: body.accountHolder,
          nowMs: clock.nowMs(),
        }),
        201,
      );
    });
};
