/**
 * Matching with the saldo on chain (SALDO_ONCHAIN): an auto mandate signs one
 * permit for its allocation, custody pulls each match from the lender's saldo
 * wallet within it, and funds the request like any saldo share.
 */
import { eq, like } from "drizzle-orm";
import { getAddress } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directContributions,
  directIdentities,
  directLoans,
  directMatches,
  relayerJobs,
  users,
} from "../db/schema";
import { ApiError } from "../errors";
import type { IdrxGateway } from "../integrations/idrx";
import type { JobRow } from "../relayer/jobs";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import {
  type DirectChain,
  directChainHandlers,
  directChainOf,
} from "./direct-chain";
import { acceptDirectOffer } from "./direct-loans";
import {
  type MatchDeps,
  matchFundedHandler,
  runMatching,
  saveMandate,
  sweepMatches,
} from "./matching";

const NOW_MS = Date.UTC(2026, 11, 12, 9);
const JT = 1_000_000;
const chain = {
  ...(directChainOf({ ...testConfig, directOnchain: true }) as DirectChain),
  saldoOnchain: true,
};
const BORROWER_WALLET = getAddress(
  "0x1000000000000000000000000000000000000001",
);
const LENDER_WALLET = getAddress("0x2000000000000000000000000000000000000002");
const handlers = directChainHandlers(chain);
const funded = matchFundedHandler(chain, { nowMs: () => NOW_MS });
// r, s and v = 27: the server only splits it; the token checks it.
const SIGNATURE = `0x${"11".repeat(32)}${"22".repeat(32)}1b` as const;

let lenderBalance = 50n * BigInt(JT) * 100n;
const idrx: IdrxGateway = {
  chainId: chain.chainId,
  token: chain.idrx,
  custody: chain.custody,
  balanceOf: async () => lenderBalance,
  deposit: async () => null,
  payOut: async () => {
    throw new Error("not in these tests");
  },
  minted: async () => false,
  nonces: async () => 0n,
};
const deps: MatchDeps & { token: `0x${string}`; custody: `0x${string}` } = {
  saldoOnchain: true,
  idrx,
  chain,
  nowMs: NOW_MS,
  token: chain.idrx,
  custody: chain.custody,
};

const mandate = {
  minAprBps: 900,
  grades: ["A", "B"] as ("A" | "B" | "C")[],
  maxPerLoan: 20 * JT,
  minTenorDays: 90,
  maxTenorDays: 360,
  allocation: 100 * JT,
  mode: "auto" as const,
  active: true,
  accepted: true as const,
};

let t: TestDb;
let borrower: string;
let lender: string;
let loanId: string;

beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  lenderBalance = 50n * BigInt(JT) * 100n;
  const made = await t.admin
    .insert(users)
    .values([
      { privyDid: "did:privy:b", saldoAddress: BORROWER_WALLET },
      { privyDid: "did:privy:l", saldoAddress: LENDER_WALLET },
    ])
    .returning({ id: users.id });
  borrower = made[0]?.id ?? "";
  lender = made[1]?.id ?? "";
  await t.admin.insert(directIdentities).values([
    { userId: borrower, status: "verified" },
    { userId: lender, status: "verified" },
  ]);
  const [row] = await t.admin
    .insert(directLoans)
    .values({
      borrowerUserId: borrower,
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok",
      requested: 5 * JT,
      principal: 5 * JT,
      aprBps: null,
      maxAprBps: 1_000,
      tenorDays: 90,
      installmentDays: 30,
      status: "verifying",
      incomeClaimId: "claim-1",
      score: 88,
      grade: "A",
      rulesVersion: "test",
      verifiedAt: new Date(NOW_MS),
    })
    .returning({ id: directLoans.id });
  loanId = row?.id ?? "";
});

const jobByKey = async (key: string) => {
  const [job] = await t.admin
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, key));
  if (!job) throw new Error(`no job ${key}`);
  return job;
};
const setJob = (key: string, status: "confirmed" | "reverted") =>
  t.admin
    .update(relayerJobs)
    .set({ status })
    .where(eq(relayerJobs.idempotencyKey, key));
const loan = async () => {
  const [row] = await t.admin
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!row) throw new Error("no loan");
  return row;
};
const matches = () => t.admin.select().from(directMatches);

/** Accepts the offer and lists it on the book, as the accept route does. */
async function listOnBook() {
  await acceptDirectOffer(t.db, {
    loanId,
    userId: borrower,
    nowMs: NOW_MS,
    chain,
    money: deps,
  });
  const create = await jobByKey(`direct:${loanId}:create`);
  const { chainLoanId } = await loan();
  await t.db.transaction((tx) =>
    handlers.created(tx, create as JobRow, {
      blockNumber: 1,
      status: "success",
      logs: [
        {
          address: chain.book,
          eventName: "LoanCreated",
          args: { id: chainLoanId ?? "" },
        },
      ],
    }),
  );
  await setJob(create.idempotencyKey, "confirmed");
  await runMatching(t.db, deps, loanId);
}

async function permitted(): Promise<string> {
  await saveMandate(t.db, deps, {
    ...mandate,
    userId: lender,
    permit: { deadline: NOW_MS / 1000 + 86_400, signature: SIGNATURE },
  });
  const [job] = await t.admin
    .select()
    .from(relayerJobs)
    .where(like(relayerJobs.idempotencyKey, "mandate-permit:%"));
  if (!job) throw new Error("no permit job");
  return job.idempotencyKey;
}

describe("auto mandate with the saldo on chain", () => {
  it("needs the saldo wallet's permit, capped at the allocation", async () => {
    await expect(
      saveMandate(t.db, deps, { ...mandate, userId: lender }),
    ).rejects.toEqual(new ApiError(409, "SIGNATURE_REQUIRED"));
    const key = await permitted();
    const job = await jobByKey(key);
    expect(job).toMatchObject({
      kind: "matchPermit",
      sender: "relayer",
      functionName: "permit",
    });
    expect((job.args as unknown[]).slice(0, 3)).toEqual([
      LENDER_WALLET,
      chain.custody,
      String(100n * BigInt(JT) * 100n),
    ]);
  });

  it("matches nothing until the permit is mined", async () => {
    await permitted();
    await listOnBook();
    expect(await matches()).toEqual([]);
    // Listed with no rate: the first lender names it, within the limit.
    expect((await loan()).aprBps).toBeNull();
  });

  it("pulls the match from the saldo wallet, then records the share on the book", async () => {
    await setJob(await permitted(), "confirmed");
    await listOnBook();
    expect((await loan()).aprBps).toBe(900);
    const [match] = await matches();
    expect(match).toMatchObject({ status: "funding", amount: 5 * JT });
    const pull = await jobByKey(`match:${match?.id}`);
    expect(pull).toMatchObject({
      kind: "matchFund",
      sender: "bridge",
      functionName: "transferFrom",
    });
    expect(pull.args).toEqual([
      LENDER_WALLET,
      chain.custody,
      String(5n * BigInt(JT) * 100n),
    ]);

    await t.db.transaction((tx) =>
      funded(tx, pull as JobRow, {
        blockNumber: 2,
        status: "success",
        logs: [
          {
            address: chain.idrx,
            eventName: "Transfer",
            args: {
              from: LENDER_WALLET,
              to: chain.custody,
              value: String(5n * BigInt(JT) * 100n),
            },
          },
        ],
      }),
    );
    expect((await matches())[0]?.status).toBe("funded");
    const shares = await t.admin
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(shares.map((row) => [row.lenderUserId, row.amount])).toEqual([
      [lender, 5 * JT],
    ]);
    expect((await loan()).status).toBe("active");
    // Custody funds the book with it, like any saldo share, at the matched rate.
    const fund = await jobByKey(
      `direct:${loanId}:fund:0:${shares[0]?.id ?? ""}`,
    );
    expect((fund.args as unknown[])[2]).toBe(900);
  });

  it("fails a pull the chain refused, so the room can go to someone else", async () => {
    await setJob(await permitted(), "confirmed");
    await listOnBook();
    const [match] = await matches();
    await setJob(`match:${match?.id}`, "reverted");
    await sweepMatches(t.db, deps);
    expect((await matches()).map((row) => row.status)).toEqual(["failed"]);
  });

  it("only counts what is in the saldo wallet", async () => {
    lenderBalance = 2n * BigInt(JT) * 100n;
    await setJob(await permitted(), "confirmed");
    await listOnBook();
    expect((await matches())[0]?.amount).toBe(2 * JT);
  });
});
