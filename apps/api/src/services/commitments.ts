import { canonicalJson } from "@lokartha/shared";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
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

/** The kinds that can be committed again, as a new version, when their preimage changes. */
const VERSIONED_KINDS: readonly CommitmentKind[] = ["feature", "decision"];

/**
 * Stores a salted commitment of `preimage` for an application and returns it.
 * The salt is 32 random bytes kept encrypted; only the commitment goes on
 * chain, so nothing there can be recomputed from the preimage. Call it with
 * the transaction that needs the commitment.
 *
 * Asking again for the same preimage returns the stored commitment. A
 * different preimage is a new version for the kinds `feature` and `decision`
 * (the highest version is the current one, older rows stay), and an error for
 * every other kind, which is committed once.
 */
export async function commit(
  tx: Db,
  config: CommitmentConfig,
  applicationId: string,
  kind: CommitmentKind,
  preimage: unknown,
): Promise<Hex> {
  return (await commitWithId(tx, config, applicationId, kind, preimage))
    .commitment;
}

/** Like `commit`, with the id of the `chain_commitments` row that holds the commitment. */
export async function commitWithId(
  tx: Db,
  config: CommitmentConfig,
  applicationId: string,
  kind: CommitmentKind,
  preimage: unknown,
): Promise<{ id: string; commitment: Hex }> {
  const preimageHash = keccak256(stringToBytes(canonicalJson(preimage)));
  // One writer at a time per application and kind, so versions never collide.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`commit:${applicationId}:${kind}`}))`,
  );
  const [latest] = await tx
    .select({
      id: chainCommitments.id,
      version: chainCommitments.version,
      commitment: chainCommitments.commitment,
      preimageHash: chainCommitments.preimageHash,
    })
    .from(chainCommitments)
    .where(
      and(
        eq(chainCommitments.applicationId, applicationId),
        eq(chainCommitments.kind, kind),
      ),
    )
    .orderBy(desc(chainCommitments.version))
    .limit(1);
  if (latest?.preimageHash === preimageHash) {
    return { id: latest.id, commitment: latest.commitment as Hex };
  }
  if (latest && !VERSIONED_KINDS.includes(kind)) {
    throw new Error(`the ${kind} commitment was made for another preimage`);
  }
  const salt = newSalt();
  const commitment = saltedCommitment(salt, preimage);
  const [row] = await tx
    .insert(chainCommitments)
    .values({
      applicationId,
      kind,
      version: (latest?.version ?? 0) + 1,
      saltEnc: encryptJson(config.columnKey, salt),
      commitment,
      preimageHash,
    })
    .returning({ id: chainCommitments.id });
  if (!row) throw new Error("commitment insert returned no row");
  return { id: row.id, commitment };
}

/** The current (highest version) commitment of `kind` for an application, if there is one. */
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
    )
    .orderBy(desc(chainCommitments.version))
    .limit(1);
  return row?.commitment as Hex | undefined;
}

/**
 * The current commitment of `kind`, only when it was made for exactly
 * `preimage`: undefined when there is none or the preimage has moved on since.
 * A read, never a write.
 */
export async function commitmentFor(
  db: Db,
  applicationId: string,
  kind: CommitmentKind,
  preimage: unknown,
): Promise<Hex | undefined> {
  const [row] = await db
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
    )
    .orderBy(desc(chainCommitments.version))
    .limit(1);
  const preimageHash = keccak256(stringToBytes(canonicalJson(preimage)));
  return row?.preimageHash === preimageHash
    ? (row.commitment as Hex)
    : undefined;
}
