import { eq, sql } from "drizzle-orm";
import type { EkycResult } from "../adapters/ekyc";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { kycDocuments } from "../db/schema";
import { audit } from "./audit";

export type KycStatus = "verified" | "failed" | "pending";

/** The borrower's eKYC status, or null when they never submitted one. */
export async function kycStatus(
  db: Db,
  borrowerId: string,
): Promise<KycStatus | null> {
  const [row] = await db
    .select({ status: kycDocuments.status })
    .from(kycDocuments)
    .where(eq(kycDocuments.borrowerId, borrowerId));
  if (!row) return null;
  return row.status === "verified" || row.status === "failed"
    ? row.status
    : "pending";
}

/**
 * Stores an eKYC outcome: verified with the identity, failed without, or
 * pending while a hosted check (Didit) runs. Only the result is kept, the
 * name and NIK encrypted; a later failure or pending never downgrades a
 * verified result.
 */
export async function recordKyc(
  db: Db,
  config: Pick<ApiConfig, "columnKey">,
  input: {
    borrowerId: string;
    actorUserId: string | null;
    identity: EkycResult | null;
    /** The demo fixture, or `didit:<session id>` for a hosted check. */
    fixtureId: string | null;
    pending?: boolean;
  },
): Promise<KycStatus> {
  const status: KycStatus = input.identity
    ? "verified"
    : input.pending
      ? "pending"
      : "failed";
  await db.transaction(async (tx) => {
    // The unique key on borrower_id keeps one row; the lock makes the
    // "never downgrade a verified result" check race-free.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${input.borrowerId}:kyc`}, 0))`,
    );
    const current = await kycStatus(tx, input.borrowerId);
    if (input.identity || current !== "verified") {
      const values = {
        ekycNameEnc: encryptJson(config.columnKey, input.identity?.name ?? ""),
        nikEnc: encryptJson(config.columnKey, input.identity?.nik ?? ""),
        status,
        fixtureId: input.fixtureId,
      };
      await tx
        .insert(kycDocuments)
        .values({ borrowerId: input.borrowerId, ...values })
        .onConflictDoUpdate({
          target: kycDocuments.borrowerId,
          set: { ...values, createdAt: sql`now()` },
        });
    }
    await audit(tx, {
      actorUserId: input.actorUserId,
      action: "kyc.submitted",
      objectType: "borrower",
      objectId: input.borrowerId,
      meta: { borrowerId: input.borrowerId, status },
    });
  });
  return status;
}
