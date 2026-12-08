import { eq } from "drizzle-orm";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { borrowers, users } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody } from "../http";
import {
  getDiditDecision,
  identityOf,
  verifyDiditWebhook,
} from "../integrations/didit";
import {
  builderReclaim,
  deliverySessionId,
  type ReclaimGateway,
} from "../integrations/reclaim";
import { PAID_INVOICE, verifyXenditToken } from "../integrations/xendit";
import { Router } from "../router";
import { directChainOf } from "../services/direct-chain";
import { recordDirectIdentity } from "../services/direct-identity";
import { settleTopup } from "../services/direct-loans";
import { recordKyc } from "../services/kyc";
import { settlePayout, settleQris } from "../services/lending";
import {
  findReclaimSession,
  markReclaimSession,
  type ReclaimSessionStatus,
  takeReclaimProofs,
} from "../services/reclaim-sessions";
import { settleWalletWithdrawal } from "../services/wallet";

const WEBHOOK_BODY_LIMIT = 256 * 1024;
const RECLAIM_BODY_LIMIT = 2 * 1024 * 1024;
const FINAL = new Set(["Approved", "Declined"]);

/** The Builder events that end a session without a signed result. */
const EVENT_STATUS = new Map<string, ReclaimSessionStatus>([
  ["verification_rejected", "rejected"],
  ["verification_error", "error"],
  ["verification_cancelled", "cancelled"],
  ["session_expired", "expired"],
]);
/** The `verification_session.status` values of a signed result that proved nothing. */
const RESULT_ENDED = new Set<unknown>(["rejected", "error", "cancelled"]);

/**
 * Callbacks from third parties. They carry no user token, so each one is
 * authenticated by its provider's signature or token before anything is read.
 */
export function webhookRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  reclaim?: ReclaimGateway;
}): Router {
  const { config, clock } = deps;
  const gateway = deps.reclaim ?? builderReclaim;
  return (
    new Router()
      /**
       * Reclaim Builder: the organization's one callback URL. The session id in
       * the envelope only finds our own row, which then names the application
       * or loan and the session id the result must carry. An unknown session is
       * acknowledged and ignored, so Builder stops retrying it. Invalid results
       * are acknowledged too, unless the failure was temporary (503).
       * Lifecycle events are unsigned: they only update the row's status, which
       * no decision depends on.
       */
      .post("/webhooks/reclaim", limitBody(RECLAIM_BODY_LIMIT), async (c) => {
        const reclaim = config.integrations.reclaim;
        if (!reclaim) throw new NotFound();
        const { db } = c.var;
        const body = await c.req.json().catch(() => null);
        const sessionId = deliverySessionId(body);
        const session = sessionId
          ? await findReclaimSession(db, sessionId)
          : null;
        if (!session) return c.json({ ok: true });
        // A repeated delivery of a result already taken.
        if (session.status === "success") return c.json({ ok: true });
        const nowMs = clock.nowMs();

        let delivery: Awaited<ReturnType<ReclaimGateway["receive"]>>;
        try {
          delivery = await gateway.receive(reclaim, body, session.id);
        } catch (error) {
          // Loaded here: a static import would take every route down if the package failed.
          const { ResultVerificationError } = await import(
            "@reclaimprotocol/client"
          );
          if (!(error instanceof ResultVerificationError)) throw error;
          await markReclaimSession(db, {
            id: session.id,
            status: "invalid",
            reason: error.reason,
            nowMs,
          });
          return c.json({ ok: false }, error.retryable ? 503 : 200);
        }

        if (delivery.kind === "event") {
          const status = EVENT_STATUS.get(delivery.event);
          if (status) {
            await markReclaimSession(db, { id: session.id, status, nowMs });
          }
          return c.json({ ok: true });
        }

        const outcome = (
          delivery.result.payload.verification_session as
            | { status?: unknown }
            | undefined
        )?.status;
        if (outcome !== "success") {
          // Anything but a success proved nothing; an unknown status is an error.
          const status = RESULT_ENDED.has(outcome)
            ? (outcome as ReclaimSessionStatus)
            : "error";
          await markReclaimSession(db, { id: session.id, status, nowMs });
          return c.json({ ok: true });
        }
        const taken = await takeReclaimProofs(
          { db, config, clock, reclaim },
          session,
          delivery.result.proofs ?? [],
        );
        await markReclaimSession(db, {
          id: session.id,
          status: taken.status,
          reason: taken.reason,
          nowMs,
        });
        return c.json({ ok: true });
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
          // `wr-`: a pay-out the saldo wallet signed (services/saldo-onchain.ts).
          if (
            data.reference_id.startsWith("wt-") ||
            data.reference_id.startsWith("wr-")
          ) {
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
