import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  koperasi,
  sourceProofs,
  users,
} from "../db/schema";
import { newRef } from "../refs";

export interface SeededApplication {
  userId: string;
  applicationId: string;
}

/** Insert one user, koperasi, borrower and application, return the ids. */
export async function seedApplication(db: Db): Promise<SeededApplication> {
  const [user] = await db
    .insert(users)
    .values({ privyDid: `did:privy:${newRef()}` })
    .returning({ id: users.id });
  const [kop] = await db
    .insert(koperasi)
    .values({ name: "Koperasi Uji", slug: `uji-${newRef()}` })
    .returning({ id: koperasi.id });
  if (!user || !kop) throw new Error("seed failed");
  const [borrower] = await db
    .insert(borrowers)
    .values({ userId: user.id, koperasiId: kop.id, applicantRef: newRef() })
    .returning({ id: borrowers.id });
  if (!borrower) throw new Error("seed failed");
  const [application] = await db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: kop.id,
      applicationRef: newRef(),
      amount: 2_000_000,
      tenorMonths: 3,
      purpose: "stok barang",
      applicationDate: "2026-11-01",
      status: "submitted",
    })
    .returning({ id: applications.id });
  if (!application) throw new Error("seed failed");
  return { userId: user.id, applicationId: application.id };
}

/** Insert a source proof with the given identifiers. */
export async function seedProof(
  db: Db,
  applicationId: string,
  claimIdentifier: string,
  nullifier: string,
): Promise<void> {
  await db.insert(sourceProofs).values({
    applicationId,
    kind: "bank",
    month: "2026-10",
    claimIdentifier,
    nullifier,
    witness: "0x0000000000000000000000000000000000000001",
    proofTimestamp: new Date("2026-11-01T00:00:00Z"),
  });
}
