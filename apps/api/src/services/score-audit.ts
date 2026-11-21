import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { auditLog } from "../db/schema";
import { audit } from "./audit";

/**
 * Record `score.computed` for an application, written by the application
 * role after the ICS transaction. With `onlyIfMissing` (a replayed score) the
 * row is added only when none exists, so a crash between the score insert and
 * its audit row heals on the next call.
 */
export async function auditScoreComputed(
  db: Db,
  entry: {
    actorUserId: string;
    applicationId: string;
    rulesVersion: string;
    onlyIfMissing: boolean;
  },
): Promise<void> {
  const { actorUserId, applicationId, rulesVersion, onlyIfMissing } = entry;
  if (onlyIfMissing) {
    const [existing] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "score.computed"),
          eq(auditLog.objectId, applicationId),
        ),
      )
      .limit(1);
    if (existing) return;
  }
  await audit(db, {
    actorUserId,
    action: "score.computed",
    objectType: "credit_score",
    objectId: applicationId,
    meta: { applicationId, rulesVersion },
  });
}
