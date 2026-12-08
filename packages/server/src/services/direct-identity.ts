import { eq } from "drizzle-orm";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { directIdentities } from "../db/schema";
import { ApiError } from "../errors";
import {
  createDiditSession,
  type DiditDecision,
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
