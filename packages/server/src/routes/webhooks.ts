import type { SourceKind } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { applications, borrowers, users } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody } from "../http";
import {
  getDiditDecision,
  identityOf,
  verifyDiditWebhook,
} from "../integrations/didit";
import {
  proofsOf,
  ReclaimProofVerifier,
  reclaimCallbackToken,
  sameToken,
} from "../integrations/reclaim";
import { PAID_INVOICE, verifyXenditToken } from "../integrations/xendit";
import { Router } from "../router";
import { directChainOf } from "../services/direct-chain";
import { recordDirectIdentity } from "../services/direct-identity";
import { settleTopup } from "../services/direct-loans";
import { recordKyc } from "../services/kyc";
import { settlePayout, settleQris } from "../services/lending";
import { intakeProof } from "../services/proof-intake";
import { settleWalletWithdrawal } from "../services/wallet";

const WEBHOOK_BODY_LIMIT = 256 * 1024;
const RECLAIM_BODY_LIMIT = 2 * 1024 * 1024;
const SOURCE_KINDS: readonly SourceKind[] = ["bank", "qris", "payroll", "ideb"];
const FINAL = new Set(["Approved", "Declined"]);

/**
 * Callbacks from third parties. They carry no user token, so each one is
 * authenticated by its provider's signature or token before anything is read.
 */
export function webhookRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
}): Router {
  const { config, clock } = deps;
  return (
    new Router()
      .post("/webhooks/reclaim", limitBody(RECLAIM_BODY_LIMIT), async (c) => {
        const reclaim = config.integrations.reclaim;
        const applicationId = c.req.query("application") ?? "";
        const kind = c.req.query("kind") as SourceKind | undefined;
        if (
          !reclaim ||
          !kind ||
          !SOURCE_KINDS.includes(kind) ||
          !sameToken(
            reclaimCallbackToken(config.nullifierKey, applicationId, kind),
            c.req.query("token"),
          )
        ) {
          throw new NotFound();
        }
        const { db } = c.var;
        const [row] = await db
          .select({ application: applications, borrower: borrowers })
          .from(applications)
          .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
          .where(eq(applications.id, applicationId));
        if (!row) throw new NotFound();
        const verifier = new ReclaimProofVerifier(reclaim, kind);
        const accepted: string[] = [];
        for (const proof of proofsOf(await c.req.json().catch(() => null))) {
          try {
            const result = await intakeProof(
              { db, config, clock, verifier },
              row.application,
              row.borrower,
              { proof },
            );
            accepted.push(result.id);
          } catch (error) {
            // A proof already taken is done; anything else is reported back.
            if (!(error instanceof ApiError) || error.code !== "PROOF_REUSED") {
              throw error;
            }
          }
        }
        return c.json({ accepted });
      })
      /**
       * Xendit: `payment.capture` pays an installment (QRIS); `payout.*`
       * settles a disbursement (v3 `v3_payout.*` is accepted too). Authenticated
       * by the dashboard callback token.
       * Duplicates and out-of-order deliveries are expected: both are idempotent.
       */
      .post("/webhooks/xendit", limitBody(WEBHOOK_BODY_LIMIT), async (c) => {
        const xendit = config.integrations.xendit;
        if (!xendit) throw new NotFound();
        if (
          !verifyXenditToken(
            xendit.webhookToken,
            c.req.header("x-callback-token"),
          )
        ) {
          return c.json({ error: "INVALID_TOKEN" }, 401);
        }
        const body = (await c.req.json().catch(() => null)) as {
          event?: string;
          data?: {
            reference_id?: string;
            status?: string;
            request_amount?: number;
            captures?: { capture_amount?: number }[];
            failure_code?: string | null;
          };
        } | null;
        const event = body?.event ?? "";
        const data = body?.data;
        const nowMs = clock.nowMs();
        // A payment page reports itself at the top level, without an event.
        const invoice = body as {
          external_id?: string;
          status?: string;
          paid_amount?: number;
        } | null;
        if (
          invoice?.external_id?.startsWith("wt-") &&
          PAID_INVOICE.includes(invoice.status ?? "")
        ) {
          await settleTopup(c.var.db, {
            referenceId: invoice.external_id,
            amount: invoice.paid_amount ?? 0,
            nowMs,
            chain: directChainOf(config),
          });
          return c.json({ ok: true });
        }
        if (!data?.reference_id) return c.json({ ok: true });
        if (event === "payment.capture" && data.status === "SUCCEEDED") {
          const captured =
            data.captures?.reduce(
              (sum, row) => sum + (row.capture_amount ?? 0),
              0,
            ) ||
            data.request_amount ||
            0;
          if (captured > 0) {
            if (data.reference_id.startsWith("wt-")) {
              await settleTopup(c.var.db, {
                referenceId: data.reference_id,
                amount: Math.round(captured),
                nowMs,
                chain: directChainOf(config),
              });
            } else {
              await settleQris(c.var.db, {
                referenceId: data.reference_id,
                amount: Math.round(captured),
                nowMs,
              });
            }
          }
        } else if (
          (event.startsWith("payout.") || event.startsWith("v3_payout.")) &&
          data.status
        ) {
          if (data.reference_id.startsWith("wt-")) {
            await settleWalletWithdrawal(c.var.db, {
              referenceId: data.reference_id,
              status: data.status,
              failureCode: data.failure_code ?? null,
              nowMs,
            });
          } else {
            await settlePayout(c.var.db, {
              referenceId: data.reference_id,
              status: data.status,
              failureCode: data.failure_code ?? null,
              nowMs,
            });
          }
        }
        return c.json({ ok: true });
      })
      .post("/webhooks/didit", limitBody(WEBHOOK_BODY_LIMIT), async (c) => {
        const didit = config.integrations.didit;
        if (!didit) throw new NotFound();
        const rawBody = new TextDecoder().decode(await c.req.bytes());
        const valid = verifyDiditWebhook({
          secret: didit.webhookSecret,
          rawBody,
          header: (name) => c.req.header(name),
          nowS: Math.floor(clock.nowMs() / 1000),
        });
        if (!valid) return c.json({ error: "INVALID_SIGNATURE" }, 401);

        const event = JSON.parse(rawBody) as {
          session_id?: string;
          status?: string;
          vendor_data?: string | null;
        };
        if (!event.session_id || !event.status || !FINAL.has(event.status)) {
          return c.json({ ok: true });
        }
        // Delivery order is not guaranteed: the decision endpoint is the truth.
        const decision = await getDiditDecision(didit.apiKey, event.session_id);
        const borrowerId = decision.vendor_data ?? event.vendor_data;
        if (!borrowerId) return c.json({ ok: true });
        // Level 1 identities are keyed by user, not by the older borrower row.
        if (borrowerId.startsWith("direct:")) {
          const userId = borrowerId.slice("direct:".length);
          const [user] = await c.var.db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, userId));
          if (!user) return c.json({ ok: true });
          await recordDirectIdentity(c.var.db, config, {
            userId: user.id,
            sessionId: event.session_id,
            decision,
            nowMs: clock.nowMs(),
          });
          return c.json({ ok: true });
        }
        const [borrower] = await c.var.db
          .select({ id: borrowers.id, userId: borrowers.userId })
          .from(borrowers)
          .where(eq(borrowers.id, borrowerId));
        if (!borrower) return c.json({ ok: true });
        await recordKyc(c.var.db, config, {
          borrowerId: borrower.id,
          actorUserId: borrower.userId,
          identity:
            decision.status === "Approved" ? identityOf(decision) : null,
          fixtureId: `didit:${event.session_id}`,
        });
        return c.json({ ok: true });
      })
  );
}
