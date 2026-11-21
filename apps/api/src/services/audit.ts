import type { Db } from "../db/client";
import { auditLog } from "../db/schema";

export interface AuditEntry {
  actorUserId: string | null;
  /** Dotted name, for example `membership.approved`. */
  action: string;
  objectType: string;
  objectId: string;
  /** Ids, enums and counts only: never personal data or request contents. */
  meta?: Record<string, string | number | boolean | string[] | null>;
}

/**
 * Append one audit row. Call it with the transaction of the mutation it
 * records, so the row exists exactly when the change does.
 */
export async function audit(tx: Db, entry: AuditEntry): Promise<void> {
  await tx.insert(auditLog).values({
    actorUserId: entry.actorUserId,
    action: entry.action,
    objectType: entry.objectType,
    objectId: entry.objectId,
    meta: entry.meta ?? null,
  });
}
