import type { Address } from "viem";
import type { PoolReader, PoolSnapshot } from "../chain/pool-reader";
import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  koperasi,
  koperasiCapital,
  loanInstallments,
  loanPayments,
  loans,
  users,
} from "../db/schema";
import { newRef } from "../refs";

/** Test helpers for the pool dashboard: a chain stand-in and a koperasi with a book. */
export function snapshot(over: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    blockNumber: 100n,
    tokenBalance: 0n,
    idleCash: 0n,
    outstandingPrincipal: 0n,
    pendingWithdrawals: 0n,
    poolValue: 0n,
    paused: false,
    params: {
      aprBps: [1800, 2100, 2400],
      maxLoanBps: 2000,
      singleApprovalLimit: 1_000_000_000n,
      withdrawDelaySeconds: 172_800,
      serviceFeeBps: 0,
    },
    ...over,
  };
}

/** Answers per pool address; a missing address fails like an unreachable node. */
export function fakeReader(
  byPool: Map<Address, PoolSnapshot>,
): PoolReader & { reads: number } {
  const reader = {
    reads: 0,
    async read(pool: { poolAddress: Address }) {
      reader.reads += 1;
      const found = byPool.get(pool.poolAddress);
      // The message carries an RPC URL, as viem's do: it must never leave the server.
      if (!found) throw new Error("fetch failed: https://rpc.example/secret");
      return found;
    },
  };
  return reader;
}

export const poolAddressOf = (digit: string): Address =>
  `0x${digit.repeat(40)}` as Address;

export const BORROWER_BUSINESS = "Warung Rahasia Bu Sari";

export interface SeededBook {
  koperasiId: string;
  applicantRef: string;
  loanId: string;
}

/**
 * A koperasi with a database-only book: Rp10.000.000 capital and one active loan
 * of Rp4.000.000 (Rp1.000.000 junior share) with one of two installments paid.
 * Cash in the book: 10.000.000 - 1.000.000 + 150.000 = Rp9.150.000.
 * Principal still out: Rp2.000.000.
 */
export async function seedBook(
  db: Db,
  slug: string,
  poolAddress: Address | null,
): Promise<SeededBook> {
  const [user] = await db
    .insert(users)
    .values({ privyDid: `did:privy:${slug}-${newRef()}` })
    .returning();
  const [kop] = await db
    .insert(koperasi)
    .values({
      name: `Koperasi ${slug}`,
      slug,
      poolAddress,
      governanceAddress: poolAddress
        ? poolAddress.replace(/^0x./, "0xa")
        : null,
    })
    .returning();
  if (!user || !kop) throw new Error("seed failed");
  const applicantRef = newRef();
  const [borrower] = await db
    .insert(borrowers)
    .values({ userId: user.id, koperasiId: kop.id, applicantRef })
    .returning();
  if (!borrower) throw new Error("seed failed");
  const [application] = await db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: kop.id,
      applicationRef: newRef(),
      amount: 4_000_000,
      tenorWeeks: 2,
      purpose: BORROWER_BUSINESS,
      applicationDate: "2026-11-01",
      status: "active",
    })
    .returning();
  if (!application) throw new Error("seed failed");
  const [loan] = await db
    .insert(loans)
    .values({
      applicationId: application.id,
      koperasiId: kop.id,
      borrowerId: borrower.id,
      segment: "micro",
      status: "active",
      grade: "A",
      decisionMode: "auto",
      requested: 4_000_000,
      creditLine: 4_000_000,
      principal: 4_000_000,
      aprBps: 1800,
      tenorDays: 14,
      repayment: "weekly",
      juniorBps: 2500,
      juniorAmount: 1_000_000,
      seniorAmount: 3_000_000,
      seniorRateBps: 1000,
      seniorOwed: 3_010_000,
      disbursedAt: new Date("2026-11-01T00:00:00Z"),
    })
    .returning();
  if (!loan) throw new Error("seed failed");
  await db.insert(loanInstallments).values([
    {
      loanId: loan.id,
      seq: 1,
      dueDate: "2026-11-08",
      principal: 2_000_000,
      interest: 12_000,
      paid: 2_012_000,
      status: "paid",
    },
    {
      loanId: loan.id,
      seq: 2,
      dueDate: "2026-11-15",
      principal: 2_000_000,
      interest: 6_000,
      // Interest is covered first, so this leaves the whole principal out.
      paid: 6_000,
      status: "due",
    },
  ]);
  await db.insert(loanPayments).values({
    loanId: loan.id,
    amount: 2_018_000,
    source: "neobank",
    seniorPart: 1_868_000,
    juniorPart: 150_000,
  });
  await db.insert(koperasiCapital).values([
    { koperasiId: kop.id, kind: "deposit", amount: 10_000_000 },
    {
      koperasiId: kop.id,
      kind: "allocate",
      amount: -1_000_000,
      loanId: loan.id,
    },
    { koperasiId: kop.id, kind: "return", amount: 150_000, loanId: loan.id },
  ]);
  return { koperasiId: kop.id, applicantRef, loanId: loan.id };
}
