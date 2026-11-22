import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { kycDocuments } from "../db/schema";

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
