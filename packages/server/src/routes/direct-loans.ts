import {
  DevProofVerifier,
  SEGMENT_PARAMS,
  VIRTUAL_ACCOUNT_BANKS,
} from "@lokartha/shared";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { ApiError, NotFound } from "../errors";
import { limitBody, ownReturnUrl, parseBody, rateLimit } from "../http";
import {
  proofsOf,
  ReclaimProofVerifier,
  reclaimCallbackToken,
  sameToken,
  startReclaim,
} from "../integrations/reclaim";
import { Router } from "../router";
import { requireRole } from "../services/account-role";
import {
  answerInvoice,
  buyerInvoice,
  buyerLink,
  payInvoice,
  simulateInvoicePayment,
} from "../services/direct-buyer";
import {
  type DirectBookGateway,
  directChainOf,
} from "../services/direct-chain";
import {
  directIdentity,
  startDirectIdentity,
  verifyDemoIdentity,
} from "../services/direct-identity";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  directBinding,
  directMetrics,
  directOverview,
  fundDirectLoan,
  fundDirectLoanFromWallet,
  payDirectLoan,
  proveDirectIncome,
  recordDataConsent,
  recordWalletTake,
  requestDirectLoan,
  reserveWalletFunding,
  startRepayment,
  walletClaimable,
} from "../services/direct-loans";

const { minPrincipal, maxPrincipal, minTenorDays, maxTenorDays } =
  SEGMENT_PARAMS.micro;

const Business = {
  businessName: z.string().trim().min(1).max(120),
  purpose: z.string().trim().min(1).max(300),
};

const NewLoan = z.union([
  z.strictObject({
    ...Business,
    product: z.literal("cashflow").default("cashflow"),
    amount: z.number().int().min(minPrincipal).max(maxPrincipal),
    tenorDays: z.number().int().min(minTenorDays).max(maxTenorDays),
  }),
  // An invoice sets its own amount and term.
  z.strictObject({ ...Business, product: z.literal("invoice") }),
]);

const Payment = z.strictObject({ amount: z.number().int().positive() });
const Proof = z.strictObject({
  proof: z.unknown(),
  /** QRIS sales, the extra evidence grade B needs. */
  qrisProof: z.unknown().optional(),
  /** The credit history report, checked along with the statement. */
  creditProof: z.unknown().optional(),
  /** The invoice to finance, for an invoice request. */
  invoiceProof: z.unknown().optional(),
  /** The borrower agreed to have this data read (UU PDP). */
  dataConsent: z.boolean().optional(),
});
const DataConsent = z.strictObject({ dataConsent: z.boolean().optional() });
const Acceptance = z.strictObject({ accept: z.literal(true) });
const Repayment = z.strictObject({
  amount: z.number().int().positive(),
  /** The app page the payment page sends the payer back to. */
  returnUrl: z.url().optional(),
});
const LinkToken = z.string().regex(/^[0-9a-f]{64}$/);
const Answer = z.strictObject({ token: LinkToken, agree: z.boolean() });
const BuyerPayment = z.strictObject({
  token: LinkToken,
  bank: z.enum(VIRTUAL_ACCOUNT_BANKS),
});
const Linked = z.strictObject({ token: LinkToken });
const IdentitySession = z.strictObject({
  returnUrl: z.string().url().optional(),
});
const Contribution = z.strictObject({
  amount: z.number().int().positive(),
  riskAccepted: z.boolean().optional(),
});

const TxHash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/) as unknown as z.ZodType<`0x${string}`>;
const WalletFunding = z.strictObject({
  txHash: TxHash,
  riskAccepted: z.boolean().optional(),
});
const WalletTake = z.strictObject({ txHash: TxHash });
const Reservation = z.strictObject({ amount: z.number().int().positive() });

/** A dev proof is small; a Reclaim callback carries attestations. */
const PROOF_BODY_LIMIT = 256 * 1024;

/** The callback token of a request's bank verification. */
const callbackToken = (config: ApiConfig, loanId: string) =>
  reclaimCallbackToken(config.nullifierKey, `direct:${loanId}`, "bank");

/**
 * The provider's callback for a bank verification started below. It has no
 * user token, so it is mounted before sign-in and checked by its own token.
 */
export const directLoanWebhooks = ({
  config,
  clock,
}: {
  config: ApiConfig;
  clock: Clock;
}): Router =>
  new Router().post(
    "/webhooks/reclaim-direct",
    limitBody(PROOF_BODY_LIMIT),
    async (c) => {
      const reclaim = config.integrations.reclaim;
      const id = z.uuid().safeParse(c.req.query("loan"));
      if (
        !reclaim ||
        !id.success ||
        !sameToken(callbackToken(config, id.data), c.req.query("token"))
      ) {
        throw new NotFound();
      }
      const verifier = new ReclaimProofVerifier(reclaim, "bank");
      for (const proof of proofsOf(await c.req.json().catch(() => null))) {
        try {
          await proveDirectIncome(
            { db: c.var.db, config, nowMs: clock.nowMs(), verifier },
            { loanId: id.data, proof },
          );
          return c.json({ accepted: true });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 422) throw error;
        }
      }
      throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
    },
  );

const loanId = (raw: string): string => {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new NotFound();
  return parsed.data;
};

/** Level 1: any verified user may borrow, and any other may lend. */
export const directLoanRoutes = ({
  clock,
  config,
  book,
}: {
  clock: Clock;
  config: ApiConfig;
  /** DirectLoanBook reads and receipts, for wallet lenders (stage 2). */
  book: DirectBookGateway;
}): Router => {
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 60,
    windowMs: 60_000,
    clock,
  });
  const buyerDeps = (db: Db) => ({ db, config, nowMs: clock.nowMs() });
  // DIRECT_ONCHAIN: the mirror on DirectLoanBook; undefined when off.
  const chain = directChainOf(config);

  return (
    new Router()
      .get("/identity", async (c) =>
        c.json(await directIdentity(c.var.db, c.var.user.id)),
      )
      .post("/identity/session", limitBody(), limiter, async (c) => {
        const { returnUrl } = await parseBody(c, IdentitySession);
        const session = await startDirectIdentity(c.var.db, config, {
          userId: c.var.user.id,
          nowMs: clock.nowMs(),
          ...(returnUrl
            ? {
                callbackUrl: ownReturnUrl(
                  config.integrations.publicAppUrl,
                  c.req.header("origin"),
                  returnUrl,
                ),
              }
            : {}),
        });
        return c.json(session, 201);
      })
      .post("/identity/demo", limitBody(), limiter, async (c) => {
        if (!config.demoTools) throw new NotFound();
        await verifyDemoIdentity(c.var.db, {
          userId: c.var.user.id,
          nowMs: clock.nowMs(),
        });
        return c.json({ status: "verified" }, 201);
      })
      /** Sample sources only: a signed sample bank proof, so the flow can be tried without a provider. */
      .get("/direct-loans/:id/demo/binding", async (c) => {
        if (!config.demoIncome) throw new NotFound();
        return c.json(
          await directBinding(c.var.db, {
            loanId: loanId(c.req.param("id")),
            userId: c.var.user.id,
          }),
        );
      })
      .post(
        "/direct-loans/:id/demo/proof",
        // Up to four proofs travel together here.
        limitBody(PROOF_BODY_LIMIT * 4),
        limiter,
        async (c) => {
          if (!config.demoIncome) throw new NotFound();
          const id = loanId(c.req.param("id"));
          const { proof, creditProof, invoiceProof, qrisProof, dataConsent } =
            await parseBody(c, Proof);
          if (!dataConsent) throw new ApiError(409, "CONSENT_REQUIRED");
          await recordDataConsent(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            sources: [
              "bank",
              ...(creditProof === undefined ? [] : ["ideb"]),
              ...(invoiceProof === undefined ? [] : ["invoice"]),
              ...(qrisProof === undefined ? [] : ["qris"]),
            ],
          });
          return c.json(
            await proveDirectIncome(
              {
                db: c.var.db,
                config,
                nowMs: clock.nowMs(),
                verifier: new DevProofVerifier(),
              },
              {
                loanId: id,
                proof,
                creditProof,
                invoiceProof,
                qrisProof,
                demo: true,
              },
            ),
          );
        },
      )
      .get("/direct-loans", async (c) =>
        c.json(await directOverview(c.var.db, c.var.user.id, clock.nowMs())),
      )
      .post("/direct-loans", limitBody(), limiter, async (c) => {
        const body = await parseBody(c, NewLoan);
        await requireRole(c.var.db, {
          userId: c.var.user.id,
          role: "borrower",
          nowMs: clock.nowMs(),
        });
        // Only the sample sources can check an invoice so far.
        if (body.product === "invoice" && !config.demoIncome) {
          throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
        }
        const loan = await requestDirectLoan(c.var.db, {
          ...body,
          userId: c.var.user.id,
          nowMs: clock.nowMs(),
        });
        return c.json(loan, 201);
      })
      /** Starts a zkTLS check of the borrower's bank account; the proof arrives at the webhook. */
      .post("/direct-loans/:id/reclaim", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const binding = await directBinding(c.var.db, {
          loanId: id,
          userId: c.var.user.id,
        });
        const { reclaim, publicAppUrl } = config.integrations;
        if (!reclaim || !publicAppUrl || !reclaim.providers.bank) {
          throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
        }
        const { dataConsent } = await parseBody(c, DataConsent);
        if (!dataConsent) throw new ApiError(409, "CONSENT_REQUIRED");
        await recordDataConsent(c.var.db, {
          loanId: id,
          userId: c.var.user.id,
          sources: ["bank"],
        });
        const query = new URLSearchParams({
          loan: id,
          token: callbackToken(config, id),
        });
        const session = await startReclaim(reclaim, {
          kind: "bank",
          ...binding,
          callbackUrl: `${publicAppUrl}/api/webhooks/reclaim-direct?${query}`,
          redirectUrl: `${publicAppUrl}/apply`,
        });
        return c.json(session, 201);
      })
      .post("/direct-loans/:id/fund", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const { amount, riskAccepted } = await parseBody(c, Contribution);
        await requireRole(c.var.db, {
          userId: c.var.user.id,
          role: "lender",
          nowMs: clock.nowMs(),
        });
        return c.json(
          await fundDirectLoan(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            amount,
            riskAccepted: riskAccepted === true,
            nowMs: clock.nowMs(),
            chain,
          }),
        );
      })
      // Stage 2: hold room for the wallet before it sends `fund`.
      .post(
        "/direct-loans/:id/fund-wallet/reserve",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { amount } = await parseBody(c, Reservation);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await reserveWalletFunding(c.var.db, {
              loanId: id,
              userId: c.var.user.id,
              amount,
              nowMs: clock.nowMs(),
            }),
            201,
          );
        },
      )
      // Stage 2: a share the lender's own wallet put into DirectLoanBook.
      .post(
        "/direct-loans/:id/fund-wallet",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { txHash, riskAccepted } = await parseBody(c, WalletFunding);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await fundDirectLoanFromWallet(c.var.db, book, {
              loanId: id,
              userId: c.var.user.id,
              txHash,
              riskAccepted: riskAccepted === true,
              nowMs: clock.nowMs(),
            }),
          );
        },
      )
      .post(
        "/direct-loans/:id/claim-wallet",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { txHash } = await parseBody(c, WalletTake);
          return c.json(
            await recordWalletTake(c.var.db, book, {
              loanId: id,
              userId: c.var.user.id,
              txHash,
              kind: "claimed",
              nowMs: clock.nowMs(),
            }),
          );
        },
      )
      .post(
        "/direct-loans/:id/refund-wallet",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { txHash } = await parseBody(c, WalletTake);
          return c.json(
            await recordWalletTake(c.var.db, book, {
              loanId: id,
              userId: c.var.user.id,
              txHash,
              kind: "refunded",
              nowMs: clock.nowMs(),
            }),
          );
        },
      )
      .get("/direct-loans/:id/claimable", limiter, async (c) =>
        c.json(
          await walletClaimable(c.var.db, book, {
            loanId: loanId(c.req.param("id")),
            userId: c.var.user.id,
          }),
        ),
      )
      .get("/direct-loans/:id/buyer-link", async (c) =>
        c.json(
          await buyerLink(buyerDeps(c.var.db), {
            loanId: loanId(c.req.param("id")),
            userId: c.var.user.id,
          }),
        ),
      )
      // The buyer of an invoice: any signed-in account holding the link.
      .get("/buyer-invoices/:id", limiter, async (c) => {
        const token = LinkToken.safeParse(c.req.query("token"));
        if (!token.success) throw new NotFound();
        return c.json(
          await buyerInvoice(buyerDeps(c.var.db), {
            loanId: loanId(c.req.param("id")),
            token: token.data,
            userId: c.var.user.id,
          }),
        );
      })
      .post("/buyer-invoices/:id/answer", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const body = await parseBody(c, Answer);
        return c.json(
          await answerInvoice(buyerDeps(c.var.db), {
            loanId: id,
            userId: c.var.user.id,
            ...body,
          }),
        );
      })
      .post("/buyer-invoices/:id/pay", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const body = await parseBody(c, BuyerPayment);
        return c.json(
          await payInvoice(buyerDeps(c.var.db), {
            loanId: id,
            userId: c.var.user.id,
            ...body,
          }),
          201,
        );
      })
      .post("/buyer-invoices/:id/simulate", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const { token } = await parseBody(c, Linked);
        await simulateInvoicePayment(buyerDeps(c.var.db), {
          loanId: id,
          token,
          userId: c.var.user.id,
        });
        return c.json({ ok: true });
      })
      .get("/direct-metrics", async (c) => {
        if (!c.var.user.isAdmin) throw new NotFound();
        return c.json(await directMetrics(c.var.db, clock.nowMs()));
      })
      .post("/direct-loans/:id/accept", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        await parseBody(c, Acceptance);
        return c.json(
          await acceptDirectOffer(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            nowMs: clock.nowMs(),
            chain,
          }),
        );
      })
      .post(
        "/direct-loans/:id/payments/checkout",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { amount, returnUrl } = await parseBody(c, Repayment);
          return c.json(
            await startRepayment(c.var.db, config, {
              loanId: id,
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
              nowMs: clock.nowMs(),
            }),
            201,
          );
        },
      )
      .post("/direct-loans/:id/cancel", limitBody(), limiter, async (c) =>
        c.json(
          await cancelDirectLoan(c.var.db, {
            loanId: loanId(c.req.param("id")),
            userId: c.var.user.id,
            nowMs: clock.nowMs(),
            chain,
          }),
        ),
      )
      .post("/direct-loans/:id/payments", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const { amount } = await parseBody(c, Payment);
        return c.json(
          await payDirectLoan(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            amount,
            nowMs: clock.nowMs(),
            chain,
          }),
        );
      })
  );
};
