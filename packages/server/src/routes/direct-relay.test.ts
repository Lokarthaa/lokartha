/**
 * Gasless wallet actions: the wallet signs, the relayer sends through the job
 * queue, the page polls the job and then records the mined transaction.
 */
import { GRADE_APR_BPS } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directContributions,
  directIdentities,
  directLoans,
  relayerJobs,
  users,
} from "../db/schema";
import type { DirectBookGateway } from "../services/direct-chain";
import { fundNonce } from "../services/direct-relay";
import { type TestApp, testApp, testConfig } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const LENDER = "did:privy:relay-lender";
const OTHER = "did:privy:relay-other";
const BORROWER = "did:privy:relay-borrower";
const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const OTHER_WALLET = getAddress("0x3333333333333333333333333333333333333333");
const BOOK = getAddress("0x5555555555555555555555555555555555555555");
const CHAIN_ID: Hex = `0x${"ab".repeat(32)}`;
const SALT: Hex = `0x${"0f".repeat(32)}`;
const SIGNATURE: Hex = `0x${"11".repeat(65)}`;
const PRINCIPAL = 5_000_000;

const book: DirectBookGateway = {
  receipt: async () => null,
  claimable: async () => 0n,
  shareOf: async () => 0n,
  loanOf: async () => {
    throw new Error("no loan");
  },
  invoiceOf: async () => {
    throw new Error("no invoice");
  },
  tokenOwner: async () => null,
  tokenValue: async () => 0n,
  tokenClaimable: async () => 0n,
};

let t: TestApp;
let loanId: string;
beforeAll(async () => {
  t = await testApp({ directOnchain: true }, TEST_NOW_MS, undefined, {
    directBook: book,
  });
});
afterAll(async () => {
  await t.close();
});

async function account(
  did: string,
  role: "lender" | null,
  wallet: Address | null,
): Promise<string> {
  await t.call(did, "GET", "/me");
  const [row] = await t.db
    .update(users)
    .set({ walletAddress: wallet, role })
    .where(eq(users.privyDid, did))
    .returning({ id: users.id });
  if (!row) throw new Error("no user");
  await t.db
    .insert(directIdentities)
    .values({ userId: row.id, status: "verified" });
  return row.id;
}

beforeEach(async () => {
  await t.reset();
  await account(LENDER, "lender", WALLET);
  await account(OTHER, "lender", OTHER_WALLET);
  const borrowerId = await account(BORROWER, null, null);
  const [loan] = await t.db
    .insert(directLoans)
    .values({
      borrowerUserId: borrowerId,
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok",
      requested: PRINCIPAL,
      principal: PRINCIPAL,
      aprBps: GRADE_APR_BPS.A,
      tenorDays: 28,
      status: "open",
      incomeClaimId: "claim-1",
      score: 88,
      grade: "A",
      rulesVersion: "test",
      verifiedAt: new Date(TEST_NOW_MS),
      acceptedAt: new Date(TEST_NOW_MS),
      listedAt: new Date(TEST_NOW_MS),
      chainLoanId: CHAIN_ID,
      chainBook: BOOK,
      chainStatus: "open",
    })
    .returning({ id: directLoans.id });
  loanId = loan?.id ?? "";
});

const reserve = (amount: number, did = LENDER) =>
  t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/reserve`, {
    amount,
  });
const permit = (amount: number, did = LENDER) =>
  t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/permit`, {
    amount,
  });
const signed = (body: Record<string, unknown>, did = LENDER) =>
  t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/signed`, {
    amount: 1_000_000,
    salt: SALT,
    validAfter: Math.floor(TEST_NOW_MS / 1000) - 60,
    validBefore: Math.floor(TEST_NOW_MS / 1000) + 600,
    signature: SIGNATURE,
    riskAccepted: true,
    ...body,
  });

describe("gasless funding", () => {
  it("gives the wallet a transfer to the book bound to this loan", async () => {
    expect((await reserve(1_000_000)).status).toBe(201);
    const response = await permit(1_000_000);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      salt: Hex;
      validBefore: number;
      typedData: {
        domain: { chainId: number; verifyingContract: string };
        primaryType: string;
        message: Record<string, string>;
      };
    };
    expect(body.typedData.primaryType).toBe("ReceiveWithAuthorization");
    expect(body.typedData.domain).toMatchObject({
      chainId: testConfig.chain.chainId,
      verifyingContract: testConfig.chain.deployments.mockIdrx,
    });
    expect(body.typedData.message).toMatchObject({
      from: WALLET,
      to: BOOK,
      value: "100000000",
      nonce: fundNonce("cashflow", BOOK, CHAIN_ID, body.salt),
    });
    expect(body.validBefore).toBeGreaterThan(TEST_NOW_MS / 1000);
  });

  it("needs the room held first, for exactly that amount", async () => {
    expect(await (await permit(1_000_000)).json()).toEqual({
      error: "RESERVATION_REQUIRED",
    });
    await reserve(1_000_000);
    expect(await (await permit(2_000_000)).json()).toEqual({
      error: "RESERVATION_REQUIRED",
    });
  });

  it("queues fundWithAuthorization from the relayer, once per signature", async () => {
    await reserve(1_000_000);
    const first = await signed({});
    expect(first.status).toBe(202);
    const { jobId } = (await first.json()) as { jobId: string };
    const again = (await (await signed({})).json()) as { jobId: string };
    expect(again.jobId).toBe(jobId);

    const jobs = await t.db.select().from(relayerJobs);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: "walletRelay",
      sender: "relayer",
      toAddress: BOOK,
      functionName: "fundWithAuthorization",
      abiRef: "directLoanBook",
      args: [
        CHAIN_ID,
        WALLET,
        "100000000",
        {
          validAfter: String(Math.floor(TEST_NOW_MS / 1000) - 60),
          validBefore: String(Math.floor(TEST_NOW_MS / 1000) + 600),
          salt: SALT,
          signature: SIGNATURE,
        },
      ],
    });
    // Nothing is recorded until the mined transaction is.
    expect(
      await t.db
        .select()
        .from(directContributions)
        .where(eq(directContributions.loanId, loanId)),
    ).toEqual([]);
  });

  it("refuses without consent or with an expired signature", async () => {
    await reserve(1_000_000);
    expect(await (await signed({ riskAccepted: false })).json()).toEqual({
      error: "CONSENT_REQUIRED",
    });
    expect(
      await (
        await signed({ validBefore: Math.floor(TEST_NOW_MS / 1000) - 1 })
      ).json(),
    ).toEqual({ error: "CHAIN_SIGNATURE_EXPIRED" });
  });
});

describe("relayed takes and job status", () => {
  it("queues claimFor only for a lender with a wallet share", async () => {
    const none = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet/relay`,
      {},
    );
    expect(none.status).toBe(404);

    const [lender] = await t.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.privyDid, LENDER));
    await t.db.insert(directContributions).values({
      loanId,
      lenderUserId: lender?.id ?? "",
      amount: 1_000_000,
      source: "wallet",
      txHash: `0x${"aa".repeat(32)}`,
    });
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet/relay`,
      {},
    );
    expect(response.status).toBe(202);
    const { jobId } = (await response.json()) as { jobId: string };
    const [job] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      functionName: "claimFor",
      args: [CHAIN_ID, WALLET],
    });

    const status = await t.call(LENDER, "GET", `/wallet-relay/${jobId}`);
    expect(await status.json()).toEqual({ status: "pending", txHash: null });
    await t.db
      .update(relayerJobs)
      .set({ status: "confirmed", txHash: `0x${"bb".repeat(32)}` })
      .where(eq(relayerJobs.id, jobId));
    expect(
      await (await t.call(LENDER, "GET", `/wallet-relay/${jobId}`)).json(),
    ).toEqual({ status: "mined", txHash: `0x${"bb".repeat(32)}` });
    // Another user's job is not theirs to see.
    expect((await t.call(OTHER, "GET", `/wallet-relay/${jobId}`)).status).toBe(
      404,
    );
  });
});

describe("funding from the saldo wallet (SALDO_ONCHAIN)", () => {
  const SALDO = getAddress("0x5555555555555555555555555555555555555555");
  beforeEach(async () => {
    // A lender with no wallet of their own: only the Lokartha saldo wallet.
    await t.db
      .update(users)
      .set({ walletAddress: null, saldoAddress: SALDO })
      .where(eq(users.privyDid, LENDER));
  });

  it("has the saldo wallet sign and fund, on the relayer's gas", async () => {
    const via = { via: "saldo" };
    const reserved = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/fund-wallet/reserve`,
      { amount: 1_000_000, ...via },
    );
    expect(reserved.status).toBe(201);
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/fund-wallet/permit`,
      { amount: 1_000_000, ...via },
    );
    const body = (await response.json()) as {
      typedData: { message: Record<string, string> };
    };
    expect(body.typedData.message.from).toBe(SALDO);
    expect((await signed(via)).status).toBe(202);
    const [job] = await t.db.select().from(relayerJobs);
    expect(job?.functionName).toBe("fundWithAuthorization");
    expect(((job?.args ?? []) as unknown[])[1]).toBe(SALDO);
  });

  it("is refused for the lender's own wallet when they have none", async () => {
    expect(await (await reserve(1_000_000)).json()).toEqual({
      error: "WALLET_NOT_BOUND",
    });
  });
});
