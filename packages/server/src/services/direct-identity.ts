import { eq } from "drizzle-orm";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { directIdentities } from "../db/schema";
import { ApiError } from "../errors";
import {
  createDiditSession,
  type DiditDecision,
  getDiditDecision,
  identityOf,
} from "../integrations/didit";

export interface DirectIdentityView {
  status: "pending" | "verified" | "failed";
}

export async function directIdentity(
  db: Db,
  userId: string,
): Promise<DirectIdentityView> {
  const [row] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, userId));
  return { status: (row?.status ?? "pending") as DirectIdentityView["status"] };
}

/** A Didit session id as it comes back on the return address. */
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * The identity status, asking Didit itself while it is still pending: a
 * webhook that never arrived (an old tunnel, a local server) must not leave a
 * finished check waiting. `returned` is the session Didit sent the browser back
 * with, which may be an earlier one than the last started. A session counts only
 * when Didit says it was started for this user.
 */
export async function refreshDirectIdentity(
  db: Db,
  config: Pick<ApiConfig, "columnKey" | "integrations">,
  input: { userId: string; nowMs: number; returned?: string },
): Promise<DirectIdentityView> {
  const [row] = await db
    .select({
      status: directIdentities.status,
      sessionId: directIdentities.sessionId,
    })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  const status = (row?.status ?? "pending") as DirectIdentityView["status"];
  const didit = config.integrations.didit;
  if (status !== "pending" || !didit) return { status };

  const returned =
    input.returned && SESSION_ID.test(input.returned) ? input.returned : null;
  const sessions = [
    ...new Set([returned, row?.sessionId ?? null].filter(Boolean)),
  ].filter((id): id is string => !!id && !id.startsWith("demo:"));
  const decisions: Array<{ sessionId: string; decision: DiditDecision }> = [];
  for (const sessionId of sessions) {
    try {
      const decision = await getDiditDecision(didit.apiKey, sessionId);
      if (decision.vendor_data === `direct:${input.userId}`) {
        decisions.push({ sessionId, decision });
      }
    } catch {
      // Didit unreachable: the webhook or the next look settles it.
    }
  }
  // An approved check wins; a declined one counts only for the last started.
  const chosen =
    decisions.find((d) => d.decision.status === "Approved") ??
    decisions.find(
      (d) => d.decision.status === "Declined" && d.sessionId === row?.sessionId,
    );
  if (!chosen) return { status };
  await recordDirectIdentity(db, config, {
    userId: input.userId,
    sessionId: chosen.sessionId,
    decision: chosen.decision,
    nowMs: input.nowMs,
  });
  return directIdentity(db, input.userId);
}

/** Starts the hosted Didit KTP check; the webhook records the outcome. */
export async function startDirectIdentity(
  db: Db,
  config: ApiConfig,
  input: { userId: string; nowMs: number; callbackUrl?: string },
): Promise<{ url: string }> {
  const { didit, publicAppUrl } = config.integrations;
  if (!didit || !publicAppUrl) {
    throw new ApiError(409, "KYC_PROVIDER_DISABLED");
  }
  // Didit always sends the user back to PUBLIC_APP_URL; the page only picks
  // the path, so a tunnel or preview address never outlives a config change.
  const balik = input.callbackUrl ? new URL(input.callbackUrl) : null;
  const session = await createDiditSession(didit, {
    vendorData: `direct:${input.userId}`,
    callback: balik
      ? `${publicAppUrl}${balik.pathname}${balik.search}`
      : `${publicAppUrl}/beranda?kyc=done`,
  });
  await db
    .insert(directIdentities)
    .values({
      userId: input.userId,
      status: "pending",
      sessionId: session.session_id,
      updatedAt: new Date(input.nowMs),
    })
    .onConflictDoUpdate({
      target: directIdentities.userId,
      set: {
        status: "pending",
        sessionId: session.session_id,
        updatedAt: new Date(input.nowMs),
      },
    });
  return { url: session.url };
}

/**
 * Demo-only shortcut: marks the user verified without a name, so the bank
 * statement's holder stands in. Only reachable when demoTools is on.
 */
export async function verifyDemoIdentity(
  db: Db,
  input: { userId: string; nowMs: number },
): Promise<void> {
  await db
    .insert(directIdentities)
    .values({
      userId: input.userId,
      status: "verified",
      sessionId: `demo:${input.userId}`,
      updatedAt: new Date(input.nowMs),
    })
    .onConflictDoUpdate({
      target: directIdentities.userId,
      set: {
        status: "verified",
        nameEnc: null,
        nikEnc: null,
        sessionId: `demo:${input.userId}`,
        updatedAt: new Date(input.nowMs),
      },
    });
}

/** Stores the Didit decision for a `direct:<userId>` vendor. */
export async function recordDirectIdentity(
  db: Db,
  config: Pick<ApiConfig, "columnKey">,
  input: {
    userId: string;
    sessionId: string;
    decision: DiditDecision;
    nowMs: number;
  },
): Promise<void> {
  const identity =
    input.decision.status === "Approved" ? identityOf(input.decision) : null;
  const status = identity ? "verified" : "failed";
  await db
    .insert(directIdentities)
    .values({
      userId: input.userId,
      status,
      nameEnc: identity ? encryptJson(config.columnKey, identity.name) : null,
      nikEnc: identity ? encryptJson(config.columnKey, identity.nik) : null,
      sessionId: input.sessionId,
      updatedAt: new Date(input.nowMs),
    })
    .onConflictDoUpdate({
      target: directIdentities.userId,
      set: {
        status,
        nameEnc: identity ? encryptJson(config.columnKey, identity.name) : null,
        nikEnc: identity ? encryptJson(config.columnKey, identity.nik) : null,
        sessionId: input.sessionId,
        updatedAt: new Date(input.nowMs),
      },
    });
}
