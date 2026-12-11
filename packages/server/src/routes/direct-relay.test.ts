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
import { RESERVATION_MS } from "../services/direct-loans";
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
/** The rate the fixture loan already has. */
const RATE = GRADE_APR_BPS.A;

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
      tenorDays: 120,
      installmentDays: 30,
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

const reserve = (amount: number, did = LENDER, aprBps = RATE) =>
  t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/reserve`, {
    amount,
    aprBps,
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
      aprBps: number;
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
      nonce: fundNonce("cashflow", BOOK, CHAIN_ID, RATE, body.salt),
    });
    expect(body.aprBps).toBe(RATE);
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
        RATE,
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

describe("the rate a signed funding carries", () => {
  /** The request as it is before any lender names a rate. */
  const unrated = () =>
    t.db
      .update(directLoans)
      .set({ aprBps: null })
      .where(eq(directLoans.id, loanId));
  const permitBody = async (did = LENDER) =>
    (await (await permit(1_000_000, did)).json()) as {
      aprBps: number;
      salt: Hex;
      typedData: { message: Record<string, string> };
    };

  it("signs the nonce of the rate the lender reserved, even before the loan has one", async () => {
    await unrated();
    expect((await reserve(1_000_000, LENDER, 1_100)).status).toBe(201);
    const body = await permitBody();
    expect(body.aprBps).toBe(1_100);
    expect(body.typedData.message.nonce).toBe(
      fundNonce("cashflow", BOOK, CHAIN_ID, 1_100, body.salt),
    );
    // Another rate is another nonce: a signature made for one cannot be sent with the other.
    expect(body.typedData.message.nonce).not.toBe(
      fundNonce("cashflow", BOOK, CHAIN_ID, 1_000, body.salt),
    );
  });

  it("sends the call at the rate that nonce commits to", async () => {
    await unrated();
    await reserve(1_000_000, LENDER, 1_100);
    expect((await signed({})).status).toBe(202);
    const [job] = await t.db.select().from(relayerJobs);
    const args = (job?.args ?? []) as unknown[];
    expect(args.slice(0, 4)).toEqual([CHAIN_ID, WALLET, "100000000", 1_100]);
    // The reservation never fixed the loan's rate: only a share does.
    const [loan] = await t.db
      .select({ aprBps: directLoans.aprBps })
      .from(directLoans)
      .where(eq(directLoans.id, loanId));
    expect(loan?.aprBps).toBeNull();
  });

  it("refuses to sign or send for a rate the loan was fixed against meanwhile", async () => {
    await unrated();
    await reserve(1_000_000, LENDER, 1_100);
    await t.db
      .update(directLoans)
      .set({ aprBps: 900 })
      .where(eq(directLoans.id, loanId));
    expect(await (await permit(1_000_000)).json()).toEqual({
      error: "RATE_MISMATCH",
    });
    expect(await (await signed({})).json()).toEqual({
      error: "RATE_MISMATCH",
    });
    expect(await t.db.select().from(relayerJobs)).toEqual([]);
  });

  it("derives the nonce from the rate", () => {
    const rates = [750, 900, 1_000, 1_200];
    const nonces = rates.map((rate) =>
      fundNonce("cashflow", BOOK, CHAIN_ID, rate, SALT),
    );
    expect(new Set(nonces).size).toBe(rates.length);
    // An invoice has no rate: its nonce is InvoiceBook's `intentNonce(FUND_INTENT, id, salt)`
    // (read from the real contract in services/direct-book-chain.test.ts).
    expect(fundNonce("invoice", BOOK, CHAIN_ID, null, SALT)).toBe(
      "0xe1d426637d8e707461aa562fb2a6b4b7c99097e5418bdda22d71d8fec759a938",
    );
    expect(fundNonce("invoice", BOOK, CHAIN_ID, null, SALT)).not.toBe(
      fundNonce("cashflow", BOOK, CHAIN_ID, 900, SALT),
    );
  });
});

describe("how long a signature lasts", () => {
  const NOW_S = Math.floor(TEST_NOW_MS / 1000);

  it("ends with the room held for it, however long a signature may last", async () => {
    await reserve(1_000_000);
    const response = await permit(1_000_000);
    const body = (await response.json()) as {
      validBefore: number;
      typedData: { message: Record<string, string> };
    };
    // Held for ten minutes; a signature may last fifteen.
    expect(body.validBefore).toBe(NOW_S + RESERVATION_MS / 1000);
    expect(body.typedData.message.validBefore).toBe(String(body.validBefore));
  });

  it("is not sent when it outlives the reservation", async () => {
    await reserve(1_000_000);
    const late = await signed({
      validBefore: NOW_S + RESERVATION_MS / 1000 + 1,
    });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "RESERVATION_REQUIRED" });
    expect(await t.db.select().from(relayerJobs)).toEqual([]);
    // Up to the reservation's own end is fine.
    expect(
      (await signed({ validBefore: NOW_S + RESERVATION_MS / 1000 })).status,
    ).toBe(202);
  });
});

describe("a request whose window is over", () => {
  it("takes no signature and sends none", async () => {
    await reserve(1_000_000);
    await t.db
      .update(directLoans)
      .set({ listedAt: new Date(TEST_NOW_MS - 30 * 86_400_000) })
      .where(eq(directLoans.id, loanId));
    expect(await (await permit(1_000_000)).json()).toEqual({
      error: "LOAN_NOT_OPEN",
    });
    expect(await (await signed({})).json()).toEqual({
      error: "LOAN_NOT_OPEN",
    });
    expect(await t.db.select().from(relayerJobs)).toEqual([]);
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
      { amount: 1_000_000, aprBps: RATE, ...via },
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
    expect(((job?.args ?? []) as unknown[])[3]).toBe(RATE);
  });

  it("is refused for the lender's own wallet when they have none", async () => {
    expect(await (await reserve(1_000_000)).json()).toEqual({
      error: "WALLET_NOT_BOUND",
    });
  });
});
