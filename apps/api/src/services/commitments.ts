import { canonicalJson } from "@lokartha/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type Hex, keccak256, stringToBytes } from "viem";
import { newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson, sha256Hex } from "../crypto";
import type { Db } from "../db/client";
import {
  type COMMITMENT_KINDS,
  CONSENT_KINDS,
  chainCommitments,
  consents,
} from "../db/schema";
import { ApiError } from "../errors";

export type CommitmentKind = (typeof COMMITMENT_KINDS)[number];

type CommitmentConfig = Pick<ApiConfig, "columnKey">;

/** What the `application` commitment covers. The purpose goes in as a hash. */
export function applicationPreimage(application: {
  id: string;
  amount: number;
  tenorWeeks: number;
  purpose: string;
}): {
  applicationId: string;
  amount: number;
  tenorWeeks: number;
  purposeHash: string;
} {
  return {
    applicationId: application.id,
    amount: application.amount,
    tenorWeeks: application.tenorWeeks,
    purposeHash: sha256Hex(application.purpose),
  };
}

/**
 * What the `consent` commitment covers: the ids and text versions of the
 * borrower's active consents, ordered by kind so the same consents always give
 * the same preimage. Both kinds must be there (409 `CONSENT_REQUIRED`).
 */
export async function consentPreimage(
  db: Db,
  borrowerId: string,
): Promise<{ consents: { id: string; kind: string; textVersion: string }[] }> {
  const rows = await db
    .select({
      id: consents.id,
      kind: consents.kind,
      textVersion: consents.textVersion,
    })
    .from(consents)
    .where(and(eq(consents.borrowerId, borrowerId), isNull(consents.revokedAt)))
    .orderBy(asc(consents.kind));
  // An application is committed to both consents, never to one of them.
  const kinds = rows.map((row) => row.kind).sort();
  if (kinds.join() !== [...CONSENT_KINDS].sort().join()) {
    throw new ApiError(409, "CONSENT_REQUIRED");
  }
  return { consents: rows };
}

/**
 * Stores a salted commitment of `preimage` for an application and returns it.
 * The salt is 32 random bytes kept encrypted; only the commitment goes on
 * chain, so nothing there can be recomputed from the preimage. Call it with
 * the transaction that needs the commitment.
 *
 * A kind is committed once: asking again for the same preimage returns the
 * stored commitment, and a different preimage is an error rather than a
 * silent second commitment.
 */
export async function commit(
  tx: Db,
  config: CommitmentConfig,
  applicationId: string,
  kind: CommitmentKind,
  preimage: unknown,
): Promise<Hex> {
  const preimageHash = keccak256(stringToBytes(canonicalJson(preimage)));
  const salt = newSalt();
  const [created] = await tx
    .insert(chainCommitments)
    .values({
      applicationId,
      kind,
      saltEnc: encryptJson(config.columnKey, salt),
      commitment: saltedCommitment(salt, preimage),
      preimageHash,
    })
    .onConflictDoNothing()
    .returning({ commitment: chainCommitments.commitment });
  if (created) return created.commitment as Hex;
  const [existing] = await tx
    .select({
      commitment: chainCommitments.commitment,
      preimageHash: chainCommitments.preimageHash,
    })
    .from(chainCommitments)
    .where(
      and(
        eq(chainCommitments.applicationId, applicationId),
        eq(chainCommitments.kind, kind),
      ),
    );
  if (!existing) throw new Error("commitment vanished after a conflict");
  if (existing.preimageHash !== preimageHash) {
    throw new Error(`the ${kind} commitment was made for another preimage`);
  }
  return existing.commitment as Hex;
}

/** The stored commitment of `kind` for an application, if there is one. */
export async function commitmentOf(
  db: Db,
  applicationId: string,
  kind: CommitmentKind,
): Promise<Hex | undefined> {
  const [row] = await db
    .select({ commitment: chainCommitments.commitment })
    .from(chainCommitments)
    .where(
      and(
        eq(chainCommitments.applicationId, applicationId),
        eq(chainCommitments.kind, kind),
      ),
    );
  return row?.commitment as Hex | undefined;
}
