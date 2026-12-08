/**
 * GET /onchain-transactions: each user sees only their own transactions, each
 * with the hash the explorer links to, and nothing a payment provider owns.
 */
import { GRADE_APR_BPS } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directBookEntries,
  directContributions,
  directLoans,
  relayerJobs,
  users,
  walletTransfers,
} from "../db/schema";
import type { OnchainTransaction } from "../services/onchain-proof";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const LENDER = "did:privy:proof-lender";
const OTHER = "did:privy:proof-other";
const BORROWER = "did:privy:proof-borrower";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS);
});
afterAll(async () => {
  await t.close();
});

async function account(did: string): Promise<string> {
  await t.call(did, "GET", "/me");
  const [row] = await t.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.privyDid, did));
  if (!row) throw new Error("no user");
  return row.id;
}

const job = (key: string, status: string, txHash: string | null, args = []) =>
  t.admin.insert(relayerJobs).values({
    kind: "directStep",
    idempotencyKey: key,
    sender: "bridge",
    toAddress: "0x5555555555555555555555555555555555555555",
    functionName: "fund",
    abiRef: "directLoanBook",
    args,
    status,
    txHash,
  });

const list = async (did: string): Promise<OnchainTransaction[]> => {
  const res = await t.call(did, "GET", "/onchain-transactions");
  expect(res.status).toBe(200);
  return (await res.json()) as OnchainTransaction[];
};

let loanId: string;
beforeEach(async () => {
  await t.reset();
  const lender = await account(LENDER);
  await account(OTHER);
  const borrower = await account(BORROWER);
  const [loan] = await t.db
    .insert(directLoans)
    .values({
      borrowerUserId: borrower,
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok",
      requested: 5_000_000,
      principal: 5_000_000,
      aprBps: GRADE_APR_BPS.A,
      tenorDays: 28,
      status: "open",
      incomeClaimId: "claim-1",
      score: 88,
      grade: "A",
      rulesVersion: "test",
    })
    .returning({ id: directLoans.id });
  loanId = loan?.id ?? "";
  await t.admin.insert(directContributions).values([
    {
      loanId,
      lenderUserId: lender,
      amount: 1_000_000,
      source: "wallet",
      txHash: hash(1),
    },
    {
      loanId,
      lenderUserId: lender,
      amount: 500_000,
      source: "saldo",
      chainJobKey: `direct:${loanId}:fund:1000000`,
    },
    // Not mirrored: no transaction to show.
    { loanId, lenderUserId: lender, amount: 200_000, source: "saldo" },
  ]);
  await job(`direct:${loanId}:fund:1000000`, "confirmed", hash(2));
  await job(`direct:${loanId}:create`, "confirmed", hash(3));
  await job(`direct:${loanId}:repay:0`, "queued", null, [
    "0xab",
    "25000000",
  ] as never);
  await t.admin.insert(directBookEntries).values({
    loanId,
    lenderUserId: lender,
    kind: "claimed",
    amount: 300_000,
    txHash: hash(4),
  });
  await t.admin.insert(walletTransfers).values([
    {
      userId: lender,
      kind: "topup",
      amount: 750_000,
      status: "succeeded",
      referenceId: "idrx-in",
      providerId: hash(5),
      bank: "IDRX",
    },
    // A payment provider's id is not a chain hash.
    {
      userId: lender,
      kind: "topup",
      amount: 100_000,
      status: "succeeded",
      referenceId: "xendit-1",
      providerId: "inv_123",
      bank: null,
    },
  ]);
});

describe("GET /onchain-transactions", () => {
  it("lists the lender's shares, claims and transfers with their hashes", async () => {
    const rows = await list(LENDER);
    const byHash = new Map(rows.map((row) => [row.txHash, row]));
    expect(rows).toHaveLength(4);
    expect(byHash.get(hash(1))).toMatchObject({
      kind: "fund",
      amount: 1_000_000,
      status: "confirmed",
      businessName: "Warung Bu Sari",
    });
    expect(byHash.get(hash(2))).toMatchObject({
      kind: "fund",
      amount: 500_000,
      status: "confirmed",
    });
    expect(byHash.get(hash(4))).toMatchObject({ kind: "claim" });
    expect(byHash.get(hash(5))).toMatchObject({
      kind: "deposit",
      amount: 750_000,
    });
  });

  it("lists the borrower's own loan steps, a queued one without a hash yet", async () => {
    const rows = await list(BORROWER);
    expect(rows.map((row) => row.kind).sort()).toEqual(["create", "repay"]);
    expect(rows.find((row) => row.kind === "repay")).toMatchObject({
      status: "pending",
      txHash: null,
      amount: 250_000,
    });
  });

  it("shows another user nothing", async () => {
    expect(await list(OTHER)).toEqual([]);
  });

  it("needs a session", async () => {
    const res = await t.call(null, "GET", "/onchain-transactions");
    expect(res.status).toBe(401);
  });
});
