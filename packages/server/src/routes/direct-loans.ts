import {
  BORROWER_MAX_APR_BPS,
  DevProofVerifier,
  LOAN_MONTHS,
  SEGMENT_PARAMS,
  VIRTUAL_ACCOUNT_BANKS,
} from "@lokartha/shared";
import { waitUntil } from "@vercel/functions";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, ownReturnUrl, parseBody, rateLimit } from "../http";
import type { IdrxGateway } from "../integrations/idrx";
import type { ZkFetcher } from "../integrations/reclaim";
import { builderReclaim, type ReclaimGateway } from "../integrations/reclaim";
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
  refreshDirectIdentity,
  startDirectIdentity,
  verifyDemoIdentity,
} from "../services/direct-identity";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  directBinding,
  directMetrics,
  directOverview,
  directPublicRecord,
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
import {
  fundingPermit,
  relayWalletFunding,
  relayWalletTake,
  walletRelayStatus,
} from "../services/direct-relay";
import { requireIdrx } from "../services/idrx";
import { runMatching } from "../services/matching";
import { onchainTransactions } from "../services/onchain-proof";
import { reclaimVerifier } from "../services/proof-intake";
import {
  directSourceProgress,
  dropKeptProofs,
  finishReading,
  keptCreditProof,
  readingUnderway,
  recordReclaimSession,
  startReading,
  takeLinkProof,
} from "../services/reclaim-sessions";
import {
  custodyFundingPermit,
  relayCustodyFunding,
} from "../services/saldo-fund";
import { relayRepayment, repaymentPermit } from "../services/saldo-repay";
import { proveSourceLink } from "../services/source-link";
import { timed } from "../services/timing";

const { minPrincipal, maxPrincipal } = SEGMENT_PARAMS.micro;

const Business = {
  businessName: z.string().trim().min(1).max(120),
  // One labelled line per answer of the business story (see the web form).
  purpose: z.string().trim().min(1).max(1200),
};

const NewLoan = z.union([
  z.strictObject({
    ...Business,
    product: z.literal("cashflow").default("cashflow"),
    amount: z.number().int().min(minPrincipal).max(maxPrincipal),
    /** Whole months, 3 to 36: one installment a month, 30 days apart. */
    termMonths: z.number().int().min(LOAN_MONTHS.min).max(LOAN_MONTHS.max),
    /** The highest yearly rate the borrower can pay, in basis points. */
    maxAprBps: z
      .number()
      .int()
      .min(BORROWER_MAX_APR_BPS.min)
      .max(BORROWER_MAX_APR_BPS.max)
      .optional(),
  }),
  // An invoice sets its own amount and term.
  z.strictObject({ ...Business, product: z.literal("invoice") }),
]);

const Payment = z.strictObject({ amount: z.number().int().positive() });
/**
 * The yearly rate in bps a share lends at. The first lender of a request
 * names it (750 to 1200: `422 RATE_OUT_OF_RANGE` otherwise); every later one
 * must name the loan's own (`409 RATE_MISMATCH`). Left to the service to judge,
 * so any number reaches it; an invoice takes none.
 */
const AprBps = z.number().optional();
const CustodyPermit = z.strictObject({
  amount: z.number().int().positive(),
  aprBps: AprBps,
});
const SignedPayment = z.strictObject({
  amount: z.number().int().positive(),
  authorization: z.strictObject({
    validAfter: z.number().int().nonnegative(),
    validBefore: z.number().int().positive(),
    nonce: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/) as unknown as z.ZodType<`0x${string}`>,
    signature: z
      .string()
      .regex(
        /^0x[0-9a-fA-F]{130,2048}$/,
      ) as unknown as z.ZodType<`0x${string}`>,
  }),
});
const SignedCustodyFunding = SignedPayment.extend({
  riskAccepted: z.literal(true),
  aprBps: AprBps,
});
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
const ReclaimStart = z.strictObject({
  dataConsent: z.boolean().optional(),
  /** Which source to prove: bank and QRIS, or bank and the invoice; iDeb and pay slips are extras. */
  kind: z.enum(["bank", "qris", "invoice", "payroll", "ideb"]).default("bank"),
});
const SourceLink = z.strictObject({
  /** Which source the one link is for; without it `link` is the bank and `qrisLink` the QRIS. */
  kind: z.enum(["bank", "qris", "payroll", "ideb"]).optional(),
  /** The link to the bank statement. */
  link: z.string().min(1).max(2048),
  /** The link to the QRIS sales; without it the request cannot be scored. */
  qrisLink: z.string().min(1).max(2048).optional(),
  dataConsent: z.boolean().optional(),
  /** With `kind: "bank"`: score from the bank alone instead of waiting for QRIS. */
  withoutQris: z.boolean().optional(),
  /**
   * Extra sources sent along with the bank or QRIS link: proved at the same
   * time, and kept before the score so the credit history counts in it.
   */
  extras: z
    .strictObject({
      ideb: z.string().min(1).max(2048).optional(),
      payroll: z.string().min(1).max(2048).optional(),
    })
    .optional(),
});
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
  aprBps: AprBps,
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
const Bytes32 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/) as unknown as z.ZodType<`0x${string}`>;
const SignedFunding = z.strictObject({
  amount: z.number().int().positive(),
  salt: Bytes32,
  validAfter: z.number().int().nonnegative(),
  validBefore: z.number().int().positive(),
  signature: z
    .string()
    .regex(/^0x[0-9a-fA-F]{130,2048}$/) as unknown as z.ZodType<`0x${string}`>,
  riskAccepted: z.boolean().optional(),
  via: z.enum(["own", "saldo"]).optional(),
});
const RelayTake = z.strictObject({
  tokenId: z
    .string()
    .regex(/^\d{1,78}$/)
    .optional(),
});
/** The room a wallet holds, at the rate it will fund at. */
const Reservation = z.strictObject({
  amount: z.number().int().positive(),
  aprBps: AprBps,
  /** Which wallet funds: the lender's own (default) or their saldo wallet. */
  via: z.enum(["own", "saldo"]).optional(),
});
/** What the wallet signs: the rate is the one its reservation holds. */
const PermitRequest = z.strictObject({
  amount: z.number().int().positive(),
  via: z.enum(["own", "saldo"]).optional(),
});

/** A dev proof is small. */
const PROOF_BODY_LIMIT = 256 * 1024;

const loanId = (raw: string): string => {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new NotFound();
  return parsed.data;
};

/** Level 1: any verified user may borrow, and any other may lend. */
/** A pasted link read within this answers at once; a slower one goes on in the background. */
const SOURCE_LINK_WAIT_MS = 8_000;

/** Keeps a task alive after the answer, on Vercel too. */
const keepRunning = (task: Promise<unknown>): void => {
  task.catch(() => {});
  waitUntil(task);
};

export const directLoanRoutes = ({
  clock,
  config,
  book,
  zkFetch,
  reclaim: gateway = builderReclaim,
  background = keepRunning,
  sourceLinkWaitMs = SOURCE_LINK_WAIT_MS,
  idrx = null,
}: {
  clock: Clock;
  config: ApiConfig;
  /** MockIDRX: the saldo wallets' token, for payments signed from them. */
  idrx?: IdrxGateway | null;
  /** Lets work go on after the answer is sent; Vercel's waitUntil when left out. */
  background?: (task: Promise<unknown>) => void;
  /** How long a pasted link is waited for before it is read in the background. */
  sourceLinkWaitMs?: number;
  /** Fetches pasted links through an attestor; the configured client when left out. */
  zkFetch?: ZkFetcher | null;
  /** DirectLoanBook reads and receipts, for wallet lenders (stage 2). */
  book: DirectBookGateway;
  reclaim?: ReclaimGateway;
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
        c.json(
          await refreshDirectIdentity(c.var.db, config, {
            userId: c.var.user.id,
            nowMs: clock.nowMs(),
            returned: c.req.query("session"),
          }),
        ),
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
        // An invoice is checked by the sample sources, or by Builder once
        // its bank and e-Faktur providers are set up.
        const builderInvoice = Boolean(
          config.integrations.reclaim?.providers.bank &&
            config.integrations.reclaim.providers.invoice,
        );
        if (
          body.product === "invoice" &&
          !config.demoIncome &&
          !builderInvoice
        ) {
          throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
        }
        const loan = await requestDirectLoan(c.var.db, {
          ...body,
          userId: c.var.user.id,
          nowMs: clock.nowMs(),
          onchainOnly: config.saldoOnchain === true,
        });
        return c.json(loan, 201);
      })
      /**
       * The borrower pastes a link to their bank statement. The server proves
       * it through a Reclaim attestor and lists the request with its score.
       */
      .post(
        "/direct-loans/:id/source-link",
        limitBody(),
        limiter,
        async (c) => {
          const id = loanId(c.req.param("id"));
          const binding = await directBinding(c.var.db, {
            loanId: id,
            userId: c.var.user.id,
          });
          const { kind, link, qrisLink, dataConsent, withoutQris, extras } =
            await parseBody(c, SourceLink);
          if (!dataConsent) throw new ApiError(409, "CONSENT_REQUIRED");
          const extraKinds = (["ideb", "payroll"] as const).filter(
            (extra) => extras?.[extra] !== undefined,
          );
          if (
            extraKinds.length > 0 &&
            (kind === "ideb" || kind === "payroll")
          ) {
            throw new InvalidRequest();
          }
          if (
            await readingUnderway(c.var.db, {
              loanId: id,
              nowMs: clock.nowMs(),
            })
          ) {
            throw new ApiError(409, "SOURCE_READING");
          }
          const reading = await startReading(c.var.db, {
            loanId: id,
            kinds: [
              ...(kind !== undefined
                ? [kind]
                : qrisLink === undefined
                  ? (["bank"] as const)
                  : (["bank", "qris"] as const)),
              ...extraKinds,
            ],
          });
          const kerja = async () => {
            // Every attestor fetch starts at once: the wait is the slowest, not the sum.
            const extraProofs = Promise.all(
              extraKinds.map((extra) =>
                timed(`prove:${extra}`, () =>
                  proveSourceLink(
                    { config, zkFetch },
                    { kind: extra, link: extras?.[extra] as string, binding },
                  ),
                ),
              ),
            );
            // Kept before the score, as if pasted first.
            const keepExtras = async () => {
              const proofs = await extraProofs;
              if (extraKinds.length === 0) return;
              await recordDataConsent(c.var.db, {
                loanId: id,
                userId: c.var.user.id,
                sources: [...extraKinds],
              });
              for (const [i, extra] of extraKinds.entries()) {
                await takeLinkProof(
                  { db: c.var.db, config, nowMs: clock.nowMs() },
                  { loanId: id, kind: extra, proof: proofs[i] },
                );
              }
            };
            // A failed extra must not leave an unhandled rejection behind.
            extraProofs.catch(() => {});
            if (kind !== undefined) {
              const [proven] = await Promise.all([
                timed(`prove:${kind}`, () =>
                  proveSourceLink({ config, zkFetch }, { kind, link, binding }),
                ),
                extraProofs,
              ]);
              await keepExtras();
              await recordDataConsent(c.var.db, {
                loanId: id,
                userId: c.var.user.id,
                sources: [kind],
              });
              return takeLinkProof(
                { db: c.var.db, config, nowMs: clock.nowMs() },
                { loanId: id, kind, proof: proven, withoutQris },
              );
            }
            // Both attestor fetches run at once: the wait is the slower one, not the sum.
            const [proof, qrisProof] = await Promise.all([
              timed("prove:bank", () =>
                proveSourceLink(
                  { config, zkFetch },
                  { kind: "bank", link, binding },
                ),
              ),
              qrisLink === undefined
                ? Promise.resolve(undefined)
                : timed("prove:qris", () =>
                    proveSourceLink(
                      { config, zkFetch },
                      { kind: "qris", link: qrisLink, binding },
                    ),
                  ),
              extraProofs,
            ]);
            await keepExtras();
            await recordDataConsent(c.var.db, {
              loanId: id,
              userId: c.var.user.id,
              sources: qrisProof === undefined ? ["bank"] : ["bank", "qris"],
            });
            const attestors = config.reclaim?.attestors ?? [];
            // A credit history pasted first is read into the same score.
            const creditProof = await keptCreditProof(c.var.db, config, id);
            const scored = await timed("score", () =>
              proveDirectIncome(
                {
                  db: c.var.db,
                  config,
                  nowMs: clock.nowMs(),
                  verifier: reclaimVerifier(
                    config.reclaim as NonNullable<ApiConfig["reclaim"]>,
                    proof,
                  ),
                  trustedWitnesses: {
                    bank: attestors,
                    qris: attestors,
                    payroll: attestors,
                    ideb: attestors,
                  },
                },
                {
                  loanId: id,
                  proof,
                  qrisProof,
                  ...(creditProof === undefined ? {} : { creditProof }),
                  sampleAccount: config.demoIncome,
                },
              ),
            ).finally(() => dropKeptProofs(c.var.db, id));
            return scored;
          };
          const job = kerja();
          // A quick read answers as before; a slow one goes on in the
          // background, and the borrower may leave the page meanwhile.
          const quick = await Promise.race([
            job.then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            ),
            new Promise<null>((resolve) =>
              setTimeout(() => resolve(null), sourceLinkWaitMs),
            ),
          ]);
          if (quick !== null) {
            await finishReading(c.var.db, {
              ids: reading,
              nowMs: clock.nowMs(),
            });
            if ("error" in quick) throw quick.error;
            return c.json(quick.value);
          }
          background(
            job.then(
              () =>
                finishReading(c.var.db, { ids: reading, nowMs: clock.nowMs() }),
              (error: unknown) => {
                console.warn(
                  `background source read failed: ${error instanceof ApiError ? error.code : error instanceof Error ? error.name : "error"}`,
                );
                return finishReading(c.var.db, {
                  ids: reading,
                  nowMs: clock.nowMs(),
                  failure:
                    error instanceof ApiError
                      ? error.code
                      : "SOURCE_FETCH_FAILED",
                });
              },
            ),
          );
          return c.json({ status: "reading" }, 202);
        },
      )
      /** Which of the two sources of a request have arrived through Reclaim. */
      .get("/direct-loans/:id/reclaim", async (c) => {
        const id = loanId(c.req.param("id"));
        await directBinding(c.var.db, { loanId: id, userId: c.var.user.id });
        return c.json(await directSourceProgress(c.var.db, id, clock.nowMs()));
      })
      /** Starts a zkTLS check of one source of the borrower's income; the proof arrives at the webhook. */
      .post("/direct-loans/:id/reclaim", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const binding = await directBinding(c.var.db, {
          loanId: id,
          userId: c.var.user.id,
        });
        const { reclaim } = config.integrations;
        const { dataConsent, kind } = await parseBody(c, ReclaimStart);
        // Every provider the request needs, or it could never be scored:
        // bank and QRIS, or bank and the invoice.
        const needed =
          kind === "invoice"
            ? [reclaim?.providers.bank, reclaim?.providers.invoice]
            : kind === "payroll" || kind === "ideb"
              ? [reclaim?.providers[kind]]
              : [reclaim?.providers.bank, reclaim?.providers.qris];
        if (!reclaim || needed.some((id) => !id)) {
          throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
        }
        if (!dataConsent) throw new ApiError(409, "CONSENT_REQUIRED");
        await recordDataConsent(c.var.db, {
          loanId: id,
          userId: c.var.user.id,
          sources: [kind],
        });
        const session = await gateway
          .start(reclaim, { kind, ...binding })
          .catch((error: unknown) => {
            // Builder refuses every session while the organization has no
            // callback subscription, among others: say so, not a bare 500.
            console.warn(
              `reclaim session refused for ${kind}: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`,
            );
            throw new ApiError(503, "PROOF_PORTAL_UNAVAILABLE");
          });
        await recordReclaimSession(c.var.db, {
          id: session.sessionId,
          purpose: "direct",
          targetId: id,
          kind,
        });
        return c.json(session, 201);
      })
      .post("/direct-loans/:id/fund", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const { amount, aprBps, riskAccepted } = await parseBody(
          c,
          Contribution,
        );
        // With the saldo on chain, a saldo share is the saldo wallet's own
        // signed funding (`fund-wallet` with `via: "saldo"`).
        if (config.saldoOnchain) throw new ApiError(409, "SIGNATURE_REQUIRED");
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
            aprBps,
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
          const { amount, aprBps, via } = await parseBody(c, Reservation);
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
              aprBps,
              nowMs: clock.nowMs(),
              ...(via ? { via } : {}),
            }),
            201,
          );
        },
      )
      // Gasless: what the wallet signs to fund without paying gas.
      .post(
        "/direct-loans/:id/fund-wallet/permit",
        limitBody(),
        limiter,
        async (c) => {
          if (!chain) throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
          const id = loanId(c.req.param("id"));
          const { amount, via } = await parseBody(c, PermitRequest);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await fundingPermit(c.var.db, chain, {
              loanId: id,
              userId: c.var.user.id,
              amount,
              nowMs: clock.nowMs(),
              ...(via ? { via } : {}),
            }),
          );
        },
      )
      // Gasless: the relayer sends the signed funding.
      .post(
        "/direct-loans/:id/fund-wallet/signed",
        limitBody(),
        limiter,
        async (c) => {
          if (!chain) throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
          const id = loanId(c.req.param("id"));
          const body = await parseBody(c, SignedFunding);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await relayWalletFunding(c.var.db, {
              loanId: id,
              userId: c.var.user.id,
              amount: body.amount,
              salt: body.salt,
              validAfter: body.validAfter,
              validBefore: body.validBefore,
              signature: body.signature,
              riskAccepted: body.riskAccepted === true,
              nowMs: clock.nowMs(),
              ...(body.via ? { via: body.via } : {}),
            }),
            202,
          );
        },
      )
      // Gasless: the relayer takes returns or a refund into the wallet.
      .post(
        "/direct-loans/:id/claim-wallet/relay",
        limitBody(),
        limiter,
        async (c) => {
          if (!chain) throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
          const id = loanId(c.req.param("id"));
          const { tokenId } = await parseBody(c, RelayTake);
          return c.json(
            await relayWalletTake(c.var.db, {
              loanId: id,
              userId: c.var.user.id,
              kind: "claim",
              tokenId,
              nowMs: clock.nowMs(),
            }),
            202,
          );
        },
      )
      .post(
        "/direct-loans/:id/refund-wallet/relay",
        limitBody(),
        limiter,
        async (c) => {
          if (!chain) throw new ApiError(409, "LOAN_NOT_ON_CHAIN");
          const id = loanId(c.req.param("id"));
          const { tokenId } = await parseBody(c, RelayTake);
          return c.json(
            await relayWalletTake(c.var.db, {
              loanId: id,
              userId: c.var.user.id,
              kind: "refund",
              tokenId,
              nowMs: clock.nowMs(),
            }),
            202,
          );
        },
      )
      .get("/wallet-relay/:job", limiter, async (c) => {
        const parsed = z.uuid().safeParse(c.req.param("job"));
        if (!parsed.success) throw new NotFound();
        return c.json(
          await walletRelayStatus(c.var.db, {
            jobId: parsed.data,
            userId: c.var.user.id,
          }),
        );
      })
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
      .get("/direct-loans/:id/public-record", limiter, async (c) =>
        c.json(
          await directPublicRecord(c.var.db, {
            loanId: loanId(c.req.param("id")),
            url: config.envioUrl,
            chainId: config.chain.chainId,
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
        const answered = await answerInvoice(buyerDeps(c.var.db), {
          loanId: id,
          userId: c.var.user.id,
          ...body,
        });
        // Confirmed by its buyer: the invoice is listed, and matched at its rate.
        if (body.agree) {
          await runMatching(
            c.var.db,
            {
              saldoOnchain: config.saldoOnchain === true,
              idrx,
              chain,
              nowMs: clock.nowMs(),
            },
            id,
          );
        }
        return c.json(answered);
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
      /** The caller's on-chain transactions, each with its hash for the explorer. */
      .get("/onchain-transactions", limiter, async (c) =>
        c.json(await onchainTransactions(c.var.db, c.var.user.id)),
      )
      .get("/direct-metrics", async (c) => {
        if (!c.var.user.isAdmin) throw new NotFound();
        return c.json(await directMetrics(c.var.db, clock.nowMs()));
      })
      .post("/direct-loans/:id/accept", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        await parseBody(c, Acceptance);
        const money = { saldoOnchain: config.saldoOnchain === true, idrx };
        const accepted = await acceptDirectOffer(c.var.db, {
          loanId: id,
          userId: c.var.user.id,
          nowMs: clock.nowMs(),
          chain,
          money,
        });
        // Listed: the mandates that fit are matched now, and auto ones funded.
        if (accepted.status === "open") {
          await runMatching(
            c.var.db,
            { ...money, chain, nowMs: clock.nowMs() },
            id,
          );
        }
        return c.json(accepted);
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
      /** SALDO_ONCHAIN: what the saldo wallet signs to fund a request off the book. */
      .post(
        "/direct-loans/:id/fund/permit",
        limitBody(),
        limiter,
        async (c) => {
          if (!config.saldoOnchain || !chain) {
            throw new ApiError(409, "SALDO_NOT_ONCHAIN");
          }
          const id = loanId(c.req.param("id"));
          const { amount, aprBps } = await parseBody(c, CustodyPermit);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await custodyFundingPermit(
              c.var.db,
              requireIdrx(idrx),
              chain.custody,
              {
                loanId: id,
                userId: c.var.user.id,
                amount,
                aprBps,
                nowMs: clock.nowMs(),
              },
            ),
          );
        },
      )
      /** SALDO_ONCHAIN: the relayer sends the signed funding; it counts once mined. */
      .post(
        "/direct-loans/:id/fund/signed",
        limitBody(),
        limiter,
        async (c) => {
          if (!config.saldoOnchain || !chain) {
            throw new ApiError(409, "SALDO_NOT_ONCHAIN");
          }
          const id = loanId(c.req.param("id"));
          const body = await parseBody(c, SignedCustodyFunding);
          await requireRole(c.var.db, {
            userId: c.var.user.id,
            role: "lender",
            nowMs: clock.nowMs(),
          });
          return c.json(
            await relayCustodyFunding(
              c.var.db,
              { token: chain.idrx, custody: chain.custody },
              {
                loanId: id,
                userId: c.var.user.id,
                amount: body.amount,
                aprBps: body.aprBps,
                riskAccepted: body.riskAccepted,
                authorization: body.authorization,
                nowMs: clock.nowMs(),
              },
            ),
            202,
          );
        },
      )
      /** SALDO_ONCHAIN: what the borrower's saldo wallet signs to pay now. */
      .post(
        "/direct-loans/:id/payments/permit",
        limitBody(),
        limiter,
        async (c) => {
          if (!config.saldoOnchain || !chain) {
            throw new ApiError(409, "SALDO_NOT_ONCHAIN");
          }
          const id = loanId(c.req.param("id"));
          const { amount } = await parseBody(c, Payment);
          return c.json(
            await repaymentPermit(c.var.db, requireIdrx(idrx), chain.custody, {
              loanId: id,
              userId: c.var.user.id,
              amount,
              nowMs: clock.nowMs(),
            }),
          );
        },
      )
      /** SALDO_ONCHAIN: the relayer sends the signed payment; it counts once mined. */
      .post(
        "/direct-loans/:id/payments/signed",
        limitBody(),
        limiter,
        async (c) => {
          if (!config.saldoOnchain || !chain) {
            throw new ApiError(409, "SALDO_NOT_ONCHAIN");
          }
          const id = loanId(c.req.param("id"));
          const body = await parseBody(c, SignedPayment);
          return c.json(
            await relayRepayment(
              c.var.db,
              { token: chain.idrx, custody: chain.custody },
              {
                loanId: id,
                userId: c.var.user.id,
                amount: body.amount,
                authorization: body.authorization,
                nowMs: clock.nowMs(),
              },
            ),
            202,
          );
        },
      )
      .post("/direct-loans/:id/payments", limitBody(), limiter, async (c) => {
        const id = loanId(c.req.param("id"));
        const { amount } = await parseBody(c, Payment);
        // With the saldo on chain the borrower's saldo wallet pays (`payments/signed`).
        if (config.saldoOnchain) throw new ApiError(409, "SIGNATURE_REQUIRED");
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
