import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  VIRTUAL_ACCOUNT_BANKS,
} from "@lokartha/shared";
import { type Address, type Hex, isAddress } from "viem";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { ApiError, NotFound } from "../errors";
import { limitBody, ownReturnUrl, parseBody, rateLimit } from "../http";
import type { IdrxGateway } from "../integrations/idrx";
import { swapRateSource, usdcRateSource } from "../integrations/rates";
import type { UsdcGateway } from "../integrations/usdc";
import { RELAY_HEADER } from "../relay-header";
import { Router } from "../router";
import { requireRole } from "../services/account-role";
import { directChainOf } from "../services/direct-chain";
import {
  checkDirectFunding,
  fundDirectLoan,
  settleTopup,
} from "../services/direct-loans";
import {
  creditDeposit,
  requireIdrx,
  saldoOnChain,
  settleWalletPayouts,
  withdrawToWallet,
} from "../services/idrx";
import { saldoTopupsInFlight } from "../services/saldo-chain";
import {
  advanceSaldoPayouts,
  saldoPermit,
  saldoWalletOf,
  startSignedPayout,
} from "../services/saldo-onchain";
import {
  executeSwap,
  quoteSwap,
  quoteSwapForRupiah,
  requireGateway,
  settleSwap,
} from "../services/usdc";
import {
  MAX_TOPUP,
  MIN_TOPUP,
  payQrisSimulated,
  refreshPendingTransfers,
  requestWithdrawal,
  simulateTopup,
  startTopup,
  walletBalance,
  walletView,
} from "../services/wallet";

const Topup = z.strictObject({
  amount: z.number().int().min(MIN_TOPUP).max(MAX_TOPUP),
  /**
   * How the money comes in: a QRIS code shown in the app (any bank or
   * e-wallet app scans it), a virtual account at `bank`, or Xendit's page.
   */
  method: z.enum(["qris", "va", "page"]).default("page"),
  bank: z.enum(VIRTUAL_ACCOUNT_BANKS).optional(),
  /** The app page the payment page sends the payer back to. */
  returnUrl: z.url().optional(),
});

const Hex32 = z.custom<Hex>(
  (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value),
);

/** The saldo wallet's signature over a {@link saldoPermit}, with SALDO_ONCHAIN on. */
const Authorization = z.strictObject({
  validAfter: z.number().int().nonnegative(),
  validBefore: z.number().int().positive(),
  nonce: Hex32,
  signature: z.custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-fA-F]{130,}$/.test(value),
  ),
});

const Permit = z.strictObject({
  action: z.enum(["redeem", "transfer"]),
  amount: z.number().int().positive().max(MAX_TOPUP),
});

const QrisPayment = z.strictObject({
  payload: z.string().min(1).max(512),
  amount: z.number().int().positive().max(MAX_TOPUP),
  authorization: Authorization.optional(),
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
  authorization: Authorization.optional(),
});

const WalletDeposit = z.strictObject({
  txHash: z.custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value),
  ),
});

const WalletWithdrawal = z.strictObject({
  amount: z.number().int().positive().max(MAX_TOPUP),
  authorization: Authorization.optional(),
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

const Contribution = z.number().int().positive();

const FundingQuote = z.strictObject({ from: Holder, amount: Contribution });

const UsdcFunding = Swap.extend({
  amount: Contribution,
  /**
   * The yearly rate in bps the share lends at, as for `POST /direct-loans/:id/fund`:
   * the first lender names it (750 to 1200), a later one the loan's own. Checked
   * before any USDC moves.
   */
  aprBps: z.number().optional(),
  riskAccepted: z.literal(true),
});

const loanIdOf = (raw: string): string => {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new NotFound();
  return parsed.data;
};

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
  // SALDO_ONCHAIN: money out is signed by the user's saldo wallet.
  const onchain = config.saldoOnchain === true;
  const signedDeps = () => ({
    gateway: requireIdrx(idrx),
    columnKey: config.columnKey,
  });
  const signature = <T>(authorization: T | undefined): T => {
    if (!authorization) throw new ApiError(409, "SIGNATURE_REQUIRED");
    return authorization;
  };
  return (
    new Router()
      .get("/wallet", async (c) => {
        const nowMs = clock.nowMs();
        if (onchain) {
          await advanceSaldoPayouts(c.var.db, {
            config,
            token: requireIdrx(idrx).token,
            nowMs,
            userId: c.var.user.id,
          });
        }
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
        const view = await walletView(c.var.db, config, c.var.user.id);
        if (!config.saldoOnchain) {
          return c.json({ ...view, onchain: false });
        }
        // A paid top-up whose mint is not in yet: have the relayer run now.
        if (
          config.saldoOnchainSince &&
          (await saldoTopupsInFlight(
            c.var.db,
            c.var.user.id,
            config.saldoOnchainSince,
          ))
        ) {
          c.header(RELAY_HEADER, "1");
        }
        // The chain is the saldo: the ledger above is only its history.
        const chain = await saldoOnChain(
          c.var.db,
          requireIdrx(idrx),
          c.var.user.id,
        );
        return c.json({
          ...view,
          balance: chain.balance,
          saldoAddress: chain.address,
          onchain: true,
        });
      })
      /** The MockIDRX in a wallet, and where to send it to count as saldo. */
      .get("/wallet/idrx", async (c) => {
        const gateway = requireIdrx(idrx);
        const from = Holder.safeParse(c.req.query("address"));
        return c.json({
          chainId: gateway.chainId,
          token: gateway.token,
          custody: gateway.custody,
          // Where a deposit goes: the saldo wallet itself when the saldo is on chain.
          depositTo: onchain
            ? await saldoWalletOf(c.var.db, c.var.user.id)
            : gateway.custody,
          balance: from.success
            ? String(await gateway.balanceOf(from.data).catch(() => 0n))
            : null,
        });
      })
      /** What the saldo wallet signs to move money out (SALDO_ONCHAIN only). */
      .post("/wallet/saldo-permit", limitBody(), limiter, async (c) => {
        if (!onchain) throw new ApiError(409, "SALDO_NOT_ONCHAIN");
        const { action, amount } = await parseBody(c, Permit);
        return c.json(
          await saldoPermit(c.var.db, requireIdrx(idrx), {
            userId: c.var.user.id,
            action,
            amount,
            nowMs: clock.nowMs(),
          }),
        );
      })
      /** Counts an IDRX transfer made from the account's own wallet into custody as saldo. */
      .post("/wallet/deposits", limitBody(), limiter, async (c) => {
        const { txHash } = await parseBody(c, WalletDeposit);
        return c.json(
          await creditDeposit(c.var.db, requireIdrx(idrx), {
            userId: c.var.user.id,
            txHash,
            nowMs: clock.nowMs(),
            ...(onchain
              ? { into: await saldoWalletOf(c.var.db, c.var.user.id) }
              : {}),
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
          const { amount, authorization } = await parseBody(
            c,
            WalletWithdrawal,
          );
          if (onchain) {
            return c.json(
              await startSignedPayout(c.var.db, signedDeps(), {
                userId: c.var.user.id,
                amount,
                destination: { kind: "wallet" },
                authorization: signature(authorization),
                nowMs: clock.nowMs(),
              }),
              201,
            );
          }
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
        const { amount, returnUrl, method, bank } = await parseBody(c, Topup);
        if (method === "va" && !bank) {
          return c.json({ error: "INVALID_REQUEST" }, 400);
        }
        return c.json(
          await startTopup(c.var.db, config, {
            userId: c.var.user.id,
            amount,
            ...(method === "qris" ? { qris: true } : {}),
            ...(method === "va" && bank ? { bank } : {}),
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
      /**
       * Funding a loan with USDC from the lender's wallet, in one step: the
       * lender signs for the Rupiah they are short of, the server swaps it into
       * the saldo and funds the loan from there. The quote covers the shortfall.
       */
      .post(
        "/direct-loans/:id/fund-usdc/quote",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanIdOf(c.req.param("id"));
          const { from, amount } = await parseBody(c, FundingQuote);
          const nowMs = clock.nowMs();
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs,
          });
          // A quote is for the money only: the rate is judged when it is spent.
          await checkDirectFunding(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            amount,
            checkRate: false,
            nowMs,
          });
          const short = amount - (await walletBalance(c.var.db, c.var.user.id));
          return c.json(
            await quoteSwapForRupiah(
              { ...swapDeps(c.var.db), rate },
              { userId: c.var.user.id, from, idr: Math.max(short, 0) },
            ),
          );
        },
      )
      .post(
        "/direct-loans/:id/fund-usdc",
        limitBody(),
        swapLimiter,
        async (c) => {
          const id = loanIdOf(c.req.param("id"));
          const { amount, aprBps, riskAccepted, ...terms } = await parseBody(
            c,
            UsdcFunding,
          );
          const nowMs = clock.nowMs();
          const userId = c.var.user.id;
          await requireRole(c.var.db, { userId, role: "lender", nowMs });
          // Refused before any USDC moves, a rate that does not fit included.
          await checkDirectFunding(c.var.db, {
            loanId: id,
            userId,
            amount,
            aprBps,
            nowMs,
          });
          const swap = await executeSwap(swapDeps(c.var.db), {
            userId,
            ...terms,
          });
          // A signed quote funds once; sending it again must not fund twice.
          if (swap.repeated) throw new ApiError(409, "QUOTE_USED");
          if (swap.status === "failed") {
            throw new ApiError(409, "USDC_SWAP_FAILED");
          }
          if (swap.status !== "succeeded") {
            // The saldo is credited once the chain confirms; funding waits for it.
            return c.json({ status: "pending" }, 202);
          }
          try {
            const loan = await fundDirectLoan(c.var.db, {
              loanId: id,
              userId,
              amount,
              aprBps,
              riskAccepted,
              nowMs: clock.nowMs(),
              chain: directChainOf(config),
            });
            return c.json({ status: "funded", loan, txHash: swap.txHash });
          } catch (error) {
            // The loan filled up meanwhile: the Rupiah stays in the saldo.
            if (error instanceof ApiError && error.status === 409) {
              throw new ApiError(409, "USDC_KEPT_IN_SALDO");
            }
            throw error;
          }
        },
      )
      .post("/wallet/withdrawals", limitBody(), limiter, async (c) => {
        const body = await parseBody(c, Withdrawal);
        if (!(body.bank in PAYOUT_DESTINATIONS)) {
          return c.json({ error: "INVALID_REQUEST" }, 400);
        }
        if (onchain) {
          if (!config.integrations.xendit) {
            throw new ApiError(409, "PAYMENT_PROVIDER_DISABLED");
          }
          return c.json(
            await startSignedPayout(c.var.db, signedDeps(), {
              userId: c.var.user.id,
              amount: body.amount,
              destination: {
                kind: "bank",
                bank: body.bank as PayoutDestination,
                accountNumber: body.accountNumber,
                accountHolder: body.accountHolder,
                ...(body.note ? { note: body.note } : {}),
              },
              authorization: signature(body.authorization),
              nowMs: clock.nowMs(),
            }),
            201,
          );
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
      // Demo only: pay a merchant's QRIS from the saldo, as a simulation.
      .post("/wallet/qris-simulasi", limitBody(), limiter, async (c) => {
        if (!config.demoTools) throw new NotFound();
        const body = await parseBody(c, QrisPayment);
        if (onchain) {
          return c.json(
            await startSignedPayout(c.var.db, signedDeps(), {
              userId: c.var.user.id,
              amount: body.amount,
              destination: { kind: "qris", payload: body.payload },
              authorization: signature(body.authorization),
              nowMs: clock.nowMs(),
            }),
            201,
          );
        }
        return c.json(
          await payQrisSimulated(c.var.db, {
            userId: c.var.user.id,
            payload: body.payload,
            amount: body.amount,
            nowMs: clock.nowMs(),
          }),
          201,
        );
      })
  );
};
