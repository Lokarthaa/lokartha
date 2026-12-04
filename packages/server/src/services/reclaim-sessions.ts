import type { SourceKind } from "@lokartha/shared";
import type { ResultProofOutcome } from "@reclaimprotocol/client";
import { and, eq, ne } from "drizzle-orm";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  type RECLAIM_SESSION_STATUSES,
  reclaimSessions,
} from "../db/schema";
import { ApiError } from "../errors";
import type { IntegrationsConfig } from "../integrations/config";
import { ReclaimProofVerifier } from "../integrations/reclaim";
import { proveDirectIncome } from "./direct-loans";
import { intakeProof } from "./proof-intake";

type ReclaimConfig = NonNullable<IntegrationsConfig["reclaim"]>;
export type ReclaimSession = typeof reclaimSessions.$inferSelect;
export type ReclaimSessionStatus = (typeof RECLAIM_SESSION_STATUSES)[number];

/** Remembers a session we just started, so its delivery can find its target. */
export async function recordReclaimSession(
  db: Db,
  input: {
    id: string;
    purpose: "application" | "direct";
    targetId: string;
    kind: SourceKind;
  },
): Promise<void> {
  await db.insert(reclaimSessions).values({ ...input, status: "pending" });
}

export async function findReclaimSession(
  db: Db,
  id: string,
): Promise<ReclaimSession | null> {
  const [row] = await db
    .select()
    .from(reclaimSessions)
    .where(eq(reclaimSessions.id, id));
  return row ?? null;
}

/**
 * Records how a session ended. A session that succeeded stays that way: a late
 * or repeated delivery cannot undo it. An `invalid` one may still succeed, when
 * Builder redelivers after a temporary failure.
 */
export async function markReclaimSession(
  db: Db,
  input: {
    id: string;
    status: ReclaimSessionStatus;
    reason?: string | null;
    nowMs: number;
  },
): Promise<void> {
  await db
    .update(reclaimSessions)
    .set({
      status: input.status,
      failureReason: input.reason ?? null,
      updatedAt: new Date(input.nowMs),
    })
    .where(
      and(
        eq(reclaimSessions.id, input.id),
        ne(reclaimSessions.status, "success"),
      ),
    );
}

export interface ReclaimIntakeDeps {
  db: Db;
  config: ApiConfig;
  clock: Clock;
  reclaim: ReclaimConfig;
}

/**
 * Takes the proofs of a verified Builder result into the application or loan
 * the session was started for, through the same intake as the demo proofs.
 * Returns how the session ended. A proof that was already taken counts as
 * taken; a proof that is rejected is a final answer (retrying the same result
 * cannot change it), so it is recorded instead of thrown. Anything else, such
 * as a database error, is thrown so Builder redelivers.
 */
export async function takeReclaimProofs(
  deps: ReclaimIntakeDeps,
  session: ReclaimSession,
  proofs: readonly ResultProofOutcome[],
): Promise<{ status: "success" | "invalid"; reason: string | null }> {
  const { db, config, clock, reclaim } = deps;
  const kind = session.kind as SourceKind;
  const verifier = new ReclaimProofVerifier(reclaim, kind);

  let take: (proof: ResultProofOutcome) => Promise<void>;
  if (session.purpose === "application") {
    const [row] = await db
      .select({ application: applications, borrower: borrowers })
      .from(applications)
      .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
      .where(eq(applications.id, session.targetId));
    if (!row) return { status: "invalid", reason: "TARGET_NOT_FOUND" };
    take = async (proof) => {
      try {
        await intakeProof(
          { db, config, clock, verifier },
          row.application,
          row.borrower,
          { proof },
        );
      } catch (error) {
        // A proof already taken is done.
        if (!(error instanceof ApiError) || error.code !== "PROOF_REUSED") {
          throw error;
        }
      }
    };
  } else {
    take = async (proof) => {
      await proveDirectIncome(
        { db, config, nowMs: clock.nowMs(), verifier },
        { loanId: session.targetId, proof },
      );
    };
  }

  let reason: string | null = null;
  let taken = false;
  for (const proof of proofs) {
    try {
      await take(proof);
      taken = true;
      // A loan takes one bank statement.
      if (session.purpose === "direct") break;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error;
      reason ??= error.code;
    }
  }
  return taken
    ? { status: "success", reason: null }
    : { status: "invalid", reason: reason ?? "NO_PROOF" };
}
