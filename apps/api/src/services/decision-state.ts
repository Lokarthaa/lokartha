import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { decisions } from "../db/schema";

/**
 * Marks the open decision of an application as replaced: by a new decision, a
 * new signed score or a reverification. Whatever was signed for it is never
 * sent. Returns whether there was one.
 */
export async function supersedeOpenDecisions(
  tx: Db,
  applicationId: string,
): Promise<boolean> {
  const replaced = await tx
    .update(decisions)
    .set({ status: "superseded" })
    .where(
      and(
        eq(decisions.applicationId, applicationId),
        eq(decisions.status, "open"),
      ),
    )
    .returning({ id: decisions.id });
  return replaced.length > 0;
}
