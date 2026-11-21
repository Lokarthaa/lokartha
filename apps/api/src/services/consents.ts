import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { CONSENT_KINDS, consents } from "../db/schema";

export type ConsentKind = (typeof CONSENT_KINDS)[number];

export const ConsentKindSchema = z.enum(CONSENT_KINDS);

/** The consent kinds the borrower has granted and not revoked. */
export async function activeConsents(
  db: Db,
  borrowerId: string,
): Promise<Set<ConsentKind>> {
  const rows = await db
    .select({ kind: consents.kind })
    .from(consents)
    .where(
      and(eq(consents.borrowerId, borrowerId), isNull(consents.revokedAt)),
    );
  const kinds = new Set<ConsentKind>();
  for (const { kind } of rows) {
    const parsed = ConsentKindSchema.safeParse(kind);
    if (parsed.success) kinds.add(parsed.data);
  }
  return kinds;
}
