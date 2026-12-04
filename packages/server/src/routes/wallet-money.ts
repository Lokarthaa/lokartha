import { PAYOUT_DESTINATIONS, type PayoutDestination } from "@lokartha/shared";
import { type Address, type Hex, isAddress } from "viem";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { limitBody, ownReturnUrl, parseBody, rateLimit } from "../http";
import type { IdrxGateway } from "../integrations/idrx";
import { swapRateSource, usdcRateSource } from "../integrations/rates";
import type { UsdcGateway } from "../integrations/usdc";
import { Router } from "../router";
import { settleTopup } from "../services/direct-loans";
import {
  creditDeposit,
  requireIdrx,
  settleWalletPayouts,
  withdrawToWallet,
} from "../services/idrx";
import {
  executeSwap,
  quoteSwap,
  requireGateway,
  settleSwap,
} from "../services/usdc";
import {
  MAX_TOPUP,
  MIN_TOPUP,
  refreshPendingTransfers,
  requestWithdrawal,
  simulateTopup,
  startTopup,
  walletView,
} from "../services/wallet";

const Topup = z.strictObject({
  amount: z.number().int().min(MIN_TOPUP).max(MAX_TOPUP),
  /** The app page the payment page sends the payer back to. */
  returnUrl: z.url().optional(),
});

const Withdrawal = z.strictObject({
  amount: z.number().int().positive(),
  bank: z.string().trim().min(1).max(20),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{5,20}$/),
  accountHolder: z.string().trim().min(1).max(120),
  note: z.string().trim().min(1).max(60).optional(),
});

const WalletDeposit = z.strictObject({
  txHash: z.custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value),
  ),
});

const WalletWithdrawal = z.strictObject({
  amount: z.number().int().positive().max(MAX_TOPUP),
});

const Holder = z.custom<Address>(
  (value) => typeof value === "string" && isAddress(value),
);

const Quote = z.strictObject({
  from: Holder,
  units: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const Swap = Quote.extend({
  idr: z.number().int().positive(),
  validBefore: z.number().int().positive(),
  signature: z.custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-fA-F]{130}$/.test(value),
  ),
});

/**
 * Money in and out of a wallet (PRD §3.4): QRIS top-up, a swap from USDC, and
 * transfers to banks and e-wallets.
 */
export const walletMoneyRoutes = ({
  clock,
  config,
  usdc,
  idrx = null,
}: {
  clock: Clock;
  config: ApiConfig;
  usdc: UsdcGateway | null;
  idrx?: IdrxGateway | null;
}): Router => {
  const market = usdcRateSource(clock);
  const rate = usdc?.swap ? swapRateSource(usdc.swap, market, clock) : market;
  const swapDeps = (db: Db) => ({
    db,
    gateway: usdc,
    quoteKey: config.fingerprintKey,
    nowMs: clock.nowMs(),
  });
  // Each swap spends the platform's gas.
  const swapLimiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 10,
    windowMs: 60_000,
    clock,
  });
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 60,
    windowMs: 60_000,
    clock,
  });
  return (
    new Router()
      .get("/wallet", async (c) => {
        const nowMs = clock.nowMs();
        await refreshPendingTransfers(c.var.db, config, {
          userId: c.var.user.id,
          nowMs,
          settleTopup,
          ...(usdc
            ? { swap: (row) => settleSwap(c.var.db, usdc, row, nowMs) }
            : {}),
        });
        if (idrx) {
          await settleWalletPayouts(c.var.db, idrx, {
            userId: c.var.user.id,
            nowMs,
          });
        }
        return c.json(await walletView(c.var.db, config, c.var.user.id));
      })
      /** The MockIDRX in a wallet, and where to send it to count as saldo. */
      .get("/wallet/idrx", async (c) => {
        const gateway = requireIdrx(idrx);
        const from = Holder.safeParse(c.req.query("address"));
        return c.json({
          chainId: gateway.chainId,
          token: gateway.token,
          custody: gateway.custody,
          balance: from.success
            ? String(await gateway.balanceOf(from.data).catch(() => 0n))
            : null,
        });
      })
      /** Counts an IDRX transfer made from the account's own wallet into custody as saldo. */
      .post("/wallet/deposits", limitBody(), limiter, async (c) => {
        const { txHash } = await parseBody(c, WalletDeposit);
        return c.json(
          await creditDeposit(c.var.db, requireIdrx(idrx), {
            userId: c.var.user.id,
            txHash,
            nowMs: clock.nowMs(),
          }),
          201,
        );
      })
      /** Sends saldo back to the account's own wallet as MockIDRX. */
      .post(
        "/wallet/withdrawals/wallet",
        limitBody(),
        swapLimiter,
        async (c) => {
          const { amount } = await parseBody(c, WalletWithdrawal);
          return c.json(
            await withdrawToWallet(c.var.db, requireIdrx(idrx), {
              userId: c.var.user.id,
              amount,
              nowMs: clock.nowMs(),
            }),
            201,
          );
        },
      )
      .post("/wallet/topups", limitBody(), limiter, async (c) => {
        const { amount, returnUrl } = await parseBody(c, Topup);
        return c.json(
          await startTopup(c.var.db, config, {
            userId: c.var.user.id,
            amount,
            ...(returnUrl
              ? {
                  returnUrl: ownReturnUrl(
                    config.integrations.publicAppUrl,
                    c.req.header("origin"),
                    returnUrl,
                  ),
                }
              : {}),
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
      .get("/wallet/usdc", async (c) => {
        const gateway = requireGateway(usdc);
        const from = Holder.safeParse(c.req.query("from"));
        const [live, balance] = await Promise.all([
          rate(),
          from.success
            ? gateway.balanceOf(from.data).catch(() => null)
            : Promise.resolve(null),
        ]);
        return c.json({
          ...live,
          chainId: gateway.chainId,
          balance: balance === null ? null : String(balance),
        });
      })
      .post("/wallet/usdc/quotes", limitBody(), limiter, async (c) => {
        const body = await parseBody(c, Quote);
        return c.json(
          await quoteSwap(
            { ...swapDeps(c.var.db), rate },
            { userId: c.var.user.id, ...body },
          ),
        );
      })
      .post("/wallet/usdc/swaps", limitBody(), swapLimiter, async (c) => {
        const body = await parseBody(c, Swap);
        return c.json(
          await executeSwap(swapDeps(c.var.db), {
            userId: c.var.user.id,
            ...body,
          }),
          201,
        );
      })
      .post("/wallet/withdrawals", limitBody(), limiter, async (c) => {
        const body = await parseBody(c, Withdrawal);
        if (!(body.bank in PAYOUT_DESTINATIONS)) {
          return c.json({ error: "INVALID_REQUEST" }, 400);
        }
        return c.json(
          await requestWithdrawal(c.var.db, config, {
            userId: c.var.user.id,
            amount: body.amount,
            bank: body.bank as PayoutDestination,
            accountNumber: body.accountNumber,
            accountHolder: body.accountHolder,
            ...(body.note ? { note: body.note } : {}),
            nowMs: clock.nowMs(),
          }),
          201,
        );
      })
  );
};
