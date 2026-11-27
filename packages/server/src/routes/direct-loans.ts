import { DevProofVerifier, SEGMENT_PARAMS } from "@lokartha/shared";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  proofsOf,
  ReclaimProofVerifier,
  reclaimCallbackToken,
  sameToken,
  startReclaim,
} from "../integrations/reclaim";
import { Router } from "../router";
import {
  directIdentity,
  startDirectIdentity,
  verifyDemoIdentity,
} from "../services/direct-identity";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  directBinding,
  directOverview,
  fundDirectLoan,
  payDirectLoan,
  proveDirectIncome,
  recordDataConsent,
  requestDirectLoan,
  startRepayment,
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
  /** The credit history report, checked along with the statement. */
  creditProof: z.unknown().optional(),
  /** The invoice to finance, for an invoice request. */
  invoiceProof: z.unknown().optional(),
  /** The borrower agreed to have this data read (UU PDP). */
  dataConsent: z.boolean().optional(),
});
const DataConsent = z.strictObject({ dataConsent: z.boolean().optional() });
const Acceptance = z.strictObject({ accept: z.literal(true) });
const IdentitySession = z.strictObject({
  returnUrl: z.string().url().optional(),
});
const Contribution = z.strictObject({
  amount: z.number().int().positive(),
  riskAccepted: z.boolean().optional(),
});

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

/** Only the configured app or the browser's own origin may receive the redirect. */
function identityCallback(
  config: ApiConfig,
  requestOrigin: string | undefined,
  returnUrl: string,
): string {
  const target = new URL(returnUrl);
  const allowed = new Set<string>();
  if (config.integrations.publicAppUrl) {
    allowed.add(new URL(config.integrations.publicAppUrl).origin);
  }
  if (requestOrigin) {
    try {
      allowed.add(new URL(requestOrigin).origin);
    } catch {
      // A malformed header cannot widen the allow list.
    }
  }
  if (!allowed.has(target.origin)) throw new InvalidRequest();
  return target.toString();
}

const loanId = (raw: string): string => {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new NotFound();
  return parsed.data;
};

/** Level 1: any verified user may borrow, and any other may lend. */
export const directLoanRoutes = ({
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
                callbackUrl: identityCallback(
                  config,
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
      /** Demo-only: a signed sample bank proof, so the flow can be tried without a provider. */
      .get("/direct-loans/:id/demo/binding", async (c) => {
        if (!config.demoTools) throw new NotFound();
        return c.json(
          await directBinding(c.var.db, {
            loanId: loanId(c.req.param("id")),
            userId: c.var.user.id,
          }),
        );
      })
      .post(
        "/direct-loans/:id/demo/proof",
        // Up to three proofs travel together here.
        limitBody(PROOF_BODY_LIMIT * 3),
        limiter,
        async (c) => {
          if (!config.demoTools) throw new NotFound();
          const id = loanId(c.req.param("id"));
          const { proof, creditProof, invoiceProof, dataConsent } =
            await parseBody(c, Proof);
          if (!dataConsent) throw new ApiError(409, "CONSENT_REQUIRED");
          await recordDataConsent(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            sources: [
              "bank",
              ...(creditProof === undefined ? [] : ["ideb"]),
              ...(invoiceProof === undefined ? [] : ["invoice"]),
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
              { loanId: id, proof, creditProof, invoiceProof, demo: true },
            ),
          );
        },
      )
      .get("/direct-loans", async (c) =>
        c.json(await directOverview(c.var.db, c.var.user.id, clock.nowMs())),
      )
      .post("/direct-loans", limitBody(), limiter, async (c) => {
        const body = await parseBody(c, NewLoan);
        // Only demo mode can check an invoice so far.
        if (body.product === "invoice" && !config.demoTools) {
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
        return c.json(
          await fundDirectLoan(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            amount,
            riskAccepted: riskAccepted === true,
            nowMs: clock.nowMs(),
          }),
        );
      })
      .post("/direct-loans/:id/accept", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        await parseBody(c, Acceptance);
        return c.json(
          await acceptDirectOffer(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
            nowMs: clock.nowMs(),
          }),
        );
      })
      .post(
        "/direct-loans/:id/payments/qris",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const { amount } = await parseBody(c, Payment);
          return c.json(
            await startRepayment(c.var.db, config, {
              loanId: id,
              userId: c.var.user.id,
              amount,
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
          }),
        );
      })
  );
};
