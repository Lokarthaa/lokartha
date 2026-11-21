import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { CONSENT_KINDS, consents } from "../db/schema";
import { ApiError } from "../errors";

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

/**
 * Require an active consent of `kind` and hold a shared lock on its rows until
 * the transaction ends, so a revocation cannot slip in between this check and
 * the write it guards. Call it with the transaction that writes.
 * Throws 409 `CONSENT_REQUIRED` when there is none.
 */
export async function requireActiveConsent(
  tx: Db,
  borrowerId: string,
  kind: ConsentKind,
): Promise<void> {
  const rows = await tx
    .select({ id: consents.id })
    .from(consents)
    .where(
      and(
        eq(consents.borrowerId, borrowerId),
        eq(consents.kind, kind),
        isNull(consents.revokedAt),
      ),
    )
    .for("share");
  if (rows.length === 0) throw new ApiError(409, "CONSENT_REQUIRED");
}

/**
 * Require both consents an application needs: `cashflow_scoring` and
 * `credit_history_review`. Each is held with a shared lock like
 * `requireActiveConsent`. Throws 409 `CONSENT_REQUIRED` when either is missing.
 */
export async function requireAllConsents(
  tx: Db,
  borrowerId: string,
): Promise<void> {
  for (const kind of CONSENT_KINDS) {
    await requireActiveConsent(tx, borrowerId, kind);
  }
}
