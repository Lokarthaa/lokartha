/**
 * With SALDO_ONCHAIN on, the saldo is the IDRX in the user's Lokartha wallet:
 * /wallet reads the chain, money in is minted to that wallet, and money out is
 * signed by it, burned by the relayer, and only then paid by Xendit. The chain
 * is faked: a relayer job is "mined" by writing its status and receipt.
 */

import { buildQris } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  relayerJobs,
  users,
  walletEntries,
  walletTransfers,
} from "../db/schema";
import type { IdrxGateway } from "../integrations/idrx";
import { RELAY_HEADER } from "../relay-header";
import { queueSaldoProofs, saldoRef } from "../services/saldo-chain";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { DIRECT_OVERRIDES, stubProviders, xenditWebhook } from "../test/direct";

const LENDER = "did:privy:saldo-onchain";
const SALDO = getAddress("0x5555555555555555555555555555555555555555");
const OWN = getAddress("0x6666666666666666666666666666666666666666");
const TOKEN = getAddress("0x4444444444444444444444444444444444444444");
const CUSTODY = getAddress("0x2222222222222222222222222222222222222222");
const REDEMPTION = `0x${"ab".repeat(32)}` as Hex;
const balances = new Map<Address, bigint>();
const gateway: IdrxGateway = {
  chainId: 84532,
  token: TOKEN,
  custody: CUSTODY,
  balanceOf: async (owner) => balances.get(getAddress(owner)) ?? 0n,
  deposit: async () => null,
  payOut: async () => {
    throw new Error("not used");
  },
  minted: async () => false,
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp(
    { ...DIRECT_OVERRIDES, saldoOnchain: true, saldoOnchainSince: new Date(0) },
    TEST_NOW_MS,
    undefined,
    { idrx: gateway },
  );
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  balances.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Wallet {
  balance: number;
  saldoAddress: string | null;
  onchain: boolean;
  transfers: Array<{
    id: string;
    status: string;
    bank: string | null;
    accountHolder: string | null;
    accountLast4: string | null;
    failureCode: string | null;
  }>;
}
const wallet = async () =>
  (await (await t.call(LENDER, "GET", "/wallet")).json()) as Wallet;

/** The account, with its saldo wallet bound and holding `rupiah`. */
async function withSaldo(rupiah: number, own: Address | null = null) {
  await t.call(LENDER, "GET", "/me");
  const [user] = await t.db
    .update(users)
    .set({ saldoAddress: SALDO, walletAddress: own })
    .where(eq(users.privyDid, LENDER))
    .returning({ id: users.id });
  if (!user) throw new Error("no user");
  balances.set(SALDO, BigInt(rupiah) * 100n);
  return user.id;
}

const authorization = {
  validAfter: Math.floor(TEST_NOW_MS / 1000) - 60,
  validBefore: Math.floor(TEST_NOW_MS / 1000) + 600,
  nonce: `0x${"01".repeat(32)}`,
  signature: `0x${"11".repeat(65)}`,
};

const jobOf = async (transferId: string) => {
  const [job] = await t.db
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, `saldo:${transferId}`));
  return job;
};
const closingOf = async (transferId: string) => {
  const [job] = await t.db
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, `saldo-close:${transferId}`));
  return job;
};

/** The relayer mined the transfer's signed call (or it reverted). */
async function mine(transferId: string, status = "confirmed") {
  await t.db
    .update(relayerJobs)
    .set({
      status,
      txHash: `0x${"cd".repeat(32)}`,
      receipt: {
        blockNumber: 1,
        status: status === "confirmed" ? "success" : "reverted",
        logs:
          status === "confirmed"
            ? [
                {
                  address: TOKEN,
                  eventName: "Redeemed",
                  args: {
                    holder: SALDO,
                    amount: "0",
                    redemptionId: REDEMPTION,
                  },
                },
              ]
            : [],
      },
    })
    .where(eq(relayerJobs.idempotencyKey, `saldo:${transferId}`));
}

/** Records what was sent to Xendit. */
function capturePayouts(answer: object = { id: "po-1", status: "ACCEPTED" }) {
  const sent: Array<Record<string, unknown>> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return Response.json(answer);
  });
  return sent;
}

describe("GET /wallet with the saldo on chain", () => {
  it("is zero, with no address, until the Lokartha wallet is bound", async () => {
    expect(await wallet()).toMatchObject({
      balance: 0,
      saldoAddress: null,
      onchain: true,
    });
  });

  it("reads the IDRX the saldo wallet holds, not the ledger", async () => {
    const userId = await withSaldo(4_060_000);
    await t.db
      .insert(walletEntries)
      .values({ userId, kind: "topup", amount: 999 });
    expect(await wallet()).toMatchObject({
      balance: 4_060_000,
      saldoAddress: SALDO,
      onchain: true,
    });
  });
});

describe("a paid top-up on its way to the saldo wallet", () => {
  it("asks for the relayer until its mint is confirmed", async () => {
    const userId = await withSaldo(0);
    const asks = async () =>
      (await t.call(LENDER, "GET", "/wallet")).headers.get(RELAY_HEADER);
    expect(await asks()).toBeNull();
    const [paid] = await t.admin
      .insert(walletTransfers)
      .values({
        userId,
        kind: "topup",
        amount: 105_000_000,
        status: "succeeded",
        referenceId: "wt-paid",
      })
      .returning({ id: walletTransfers.id });
    expect(await asks()).toBe("1");
    await queueSaldoProofs(
      t.db,
      { idrx: TOKEN, custody: CUSTODY },
      { saldoOnchain: true, since: new Date(0) },
    );
    expect(await asks()).toBe("1"); // queued, not mined yet
    await t.admin
      .update(relayerJobs)
      .set({ status: "confirmed" })
      .where(eq(relayerJobs.idempotencyKey, `saldo:${paid?.id}`));
    expect(await asks()).toBeNull();
  });
});

describe("POST /wallet/saldo-permit", () => {
  const permit = (body: object) =>
    t.call(LENDER, "POST", "/wallet/saldo-permit", body);

  it("asks the saldo wallet to sign a redeem of exactly the amount", async () => {
    await withSaldo(100_000);
    const response = await permit({ action: "redeem", amount: 60_000 });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      typedData: { primaryType: string; message: Record<string, string> };
    };
    expect(body.typedData.primaryType).toBe("RedeemWithAuthorization");
    expect(body.typedData.message).toMatchObject({
      holder: SALDO,
      amount: "6000000",
    });
  });

  it("sends a transfer only to the account's own connected wallet", async () => {
    await withSaldo(100_000, OWN);
    const body = (await (
      await permit({ action: "transfer", amount: 10_000 })
    ).json()) as { typedData: { message: Record<string, string> } };
    expect(body.typedData.message).toMatchObject({ from: SALDO, to: OWN });
  });

  it("refuses more than the saldo wallet holds", async () => {
    await withSaldo(50_000);
    const response = await permit({ action: "redeem", amount: 60_000 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "INSUFFICIENT_BALANCE",
    });
  });

  it("refuses before the saldo wallet is bound", async () => {
    const response = await permit({ action: "redeem", amount: 10_000 });
    expect(await response.json()).toMatchObject({
      error: "SALDO_WALLET_NOT_BOUND",
    });
  });
});

describe("a withdrawal signed by the saldo wallet", () => {
  const bank = {
    amount: 60_000,
    bank: "BCA",
    accountNumber: "1234567890",
    accountHolder: "Sari",
  };
  const withdraw = () =>
    t.call(LENDER, "POST", "/wallet/withdrawals", { ...bank, authorization });

  it("needs the signature", async () => {
    await withSaldo(100_000);
    const response = await t.call(LENDER, "POST", "/wallet/withdrawals", bank);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "SIGNATURE_REQUIRED",
    });
  });

  it("burns first, pays Xendit only once the burn is mined, then settles", async () => {
    await withSaldo(100_000);
    const sent = capturePayouts();
    const response = await withdraw();
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const job = await jobOf(id);
    expect(job).toMatchObject({
      kind: "saldoRelay",
      sender: "relayer",
      functionName: "redeemWithAuthorization",
    });
    expect(((job?.args ?? []) as unknown[]).slice(0, 2)).toEqual([
      SALDO,
      "6000000",
    ]);

    // Not mined yet: nothing goes to Xendit.
    await wallet();
    expect(sent).toHaveLength(0);

    await mine(id);
    await wallet();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      amount: 60_000,
      channel_properties: { account_number: "1234567890" },
    });
    const [row] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.id, id));
    expect(row).toMatchObject({ providerId: "po-1", payoutEnc: null });
    // Read again: the payout is not made twice.
    await wallet();
    expect(sent).toHaveLength(1);

    await xenditWebhook(t, {
      event: "payout.succeeded",
      data: { reference_id: row?.referenceId, status: "SUCCEEDED" },
    });
    expect((await wallet()).transfers[0]?.status).toBe("succeeded");
    expect(await closingOf(id)).toMatchObject({
      functionName: "settleRedemption",
      sender: "bridge",
      args: [REDEMPTION],
    });
  });

  it("mints the IDRX back when Xendit refuses the payout", async () => {
    await withSaldo(100_000);
    stubProviders({});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(
        { error_code: "INVALID_DESTINATION", message: "no" },
        { status: 400 },
      ),
    );
    const { id } = (await (await withdraw()).json()) as { id: string };
    await mine(id);
    const after = await wallet();
    expect(after.transfers[0]).toMatchObject({ id, status: "failed" });
    await wallet();
    expect(await closingOf(id)).toMatchObject({
      functionName: "reverseRedemption",
      args: [REDEMPTION],
    });
  });

  it("fails with nothing taken when the burn reverts", async () => {
    await withSaldo(100_000);
    const sent = capturePayouts();
    const { id } = (await (await withdraw()).json()) as { id: string };
    await mine(id, "reverted");
    expect((await wallet()).transfers[0]).toMatchObject({
      status: "failed",
      failureCode: "CHAIN_FAILED",
    });
    expect(sent).toHaveLength(0);
    expect(await closingOf(id)).toBeUndefined();
  });
});

describe("QRIS and the user's own wallet, signed by the saldo wallet", () => {
  it("pays a QRIS merchant by burning, settled at once", async () => {
    await withSaldo(100_000);
    const payload = buildQris({
      merchantName: "Warung Bu Tini",
      merchantCity: "Bandung",
    });
    const response = await t.call(LENDER, "POST", "/wallet/qris-simulasi", {
      payload,
      amount: 25_000,
      authorization,
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    await mine(id);
    expect((await wallet()).transfers[0]).toMatchObject({
      id,
      status: "succeeded",
      accountHolder: "Warung Bu Tini",
    });
    await wallet();
    expect(await closingOf(id)).toMatchObject({
      functionName: "settleRedemption",
    });
  });

  it("moves saldo to the connected wallet with a signed transfer", async () => {
    await withSaldo(100_000, OWN);
    const response = await t.call(
      LENDER,
      "POST",
      "/wallet/withdrawals/wallet",
      { amount: 10_000, authorization },
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const job = await jobOf(id);
    expect(job?.functionName).toBe("transferWithAuthorization");
    expect(((job?.args ?? []) as unknown[]).slice(0, 3)).toEqual([
      SALDO,
      OWN,
      "1000000",
    ]);
    await mine(id);
    expect((await wallet()).transfers[0]).toMatchObject({
      status: "succeeded",
    });
    expect(await closingOf(id)).toBeUndefined();
  });
});

describe("money in", () => {
  it("mints a top-up to the saldo wallet, and a USDC swap is passed on from custody", async () => {
    const userId = await withSaldo(0);
    const insert = (referenceId: string, bank: string | null) =>
      t.admin
        .insert(walletTransfers)
        .values({
          userId,
          kind: "topup",
          amount: 100_000,
          status: "succeeded",
          referenceId,
          bank,
        })
        .returning({ id: walletTransfers.id })
        .then(([row]) => row?.id ?? "");
    const paid = await insert("wt-1", null);
    const swapped = await insert("wt-2", "USDC");
    await queueSaldoProofs(
      t.db,
      { idrx: TOKEN, custody: CUSTODY },
      { saldoOnchain: true, since: new Date(0) },
    );
    expect(await jobOf(paid)).toMatchObject({
      functionName: "mintToWallet",
      args: [SALDO, "10000000", saldoRef(paid)],
    });
    expect(await jobOf(swapped)).toMatchObject({
      functionName: "transfer",
      args: [SALDO, "10000000"],
    });
  });

  it("keeps top-ups before the cutover, and those that pay a loan, in custody", async () => {
    const userId = await withSaldo(0);
    const insert = (referenceId: string, createdAt: Date) =>
      t.admin
        .insert(walletTransfers)
        .values({
          userId,
          kind: "topup",
          amount: 100_000,
          status: "succeeded",
          referenceId,
          createdAt,
        })
        .returning({ id: walletTransfers.id })
        .then(([row]) => row?.id ?? "");
    const since = new Date("2026-11-01T00:00:00Z");
    const before = await insert("wt-old", new Date("2026-10-01T00:00:00Z"));
    const forLoan = await insert(
      "wt-repay-1",
      new Date("2026-11-02T00:00:00Z"),
    );
    const swapBefore = await t.admin
      .insert(walletTransfers)
      .values({
        userId,
        kind: "topup",
        amount: 100_000,
        status: "succeeded",
        referenceId: "wt-swap-old",
        bank: "USDC",
        createdAt: new Date("2026-10-01T00:00:00Z"),
      })
      .returning({ id: walletTransfers.id })
      .then(([row]) => row?.id ?? "");
    await queueSaldoProofs(
      t.db,
      { idrx: TOKEN, custody: CUSTODY },
      { saldoOnchain: true, since },
    );
    expect((await jobOf(before))?.args).toEqual([
      CUSTODY,
      "10000000",
      saldoRef(before),
    ]);
    expect((await jobOf(forLoan))?.args).toEqual([
      CUSTODY,
      "10000000",
      saldoRef(forLoan),
    ]);
    // Its IDRX was minted to custody by the swap: no proof of its own.
    expect(await jobOf(swapBefore)).toBeUndefined();
  });

  it("waits for the saldo wallet before minting", async () => {
    await t.call(LENDER, "GET", "/me");
    const [user] = await t.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.privyDid, LENDER));
    await t.admin.insert(walletTransfers).values({
      userId: user?.id ?? "",
      kind: "topup",
      amount: 100_000,
      status: "succeeded",
      referenceId: "wt-3",
    });
    expect(
      await queueSaldoProofs(
        t.db,
        { idrx: TOKEN, custody: CUSTODY },
        { saldoOnchain: true, since: new Date(0) },
      ),
    ).toBe(0);
    const jobs = await t.db
      .select()
      .from(relayerJobs)
      .where(and(eq(relayerJobs.kind, "saldoProof")));
    expect(jobs).toHaveLength(0);
  });
});
