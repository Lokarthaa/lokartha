/**
 * Level 1 money from the lender's own wallet: MockIDRX sent to custody becomes saldo, and saldo
 * goes back to the same wallet. The chain is the boundary and is faked.
 */
import { eq } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { getAddress } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { users, walletTransfers } from "../db/schema";
import { type IdrxGateway, IdrxRefused } from "../integrations/idrx";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const LENDER = "did:privy:lender-wallet";
const OTHER = "did:privy:other-wallet";
const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const OTHER_WALLET = getAddress("0x3333333333333333333333333333333333333333");
const CUSTODY = getAddress("0x2222222222222222222222222222222222222222");
const TOKEN = getAddress("0x4444444444444444444444444444444444444444");
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

const chain = {
  deposits: new Map<Hex, { from: Address; units: bigint }>(),
  minted: new Set<Hex>(),
  payouts: [] as Array<{ to: Address; units: bigint; ref: Hex }>,
  outcome: "ok" as "ok" | "refused" | "unknown",
};
const gateway: IdrxGateway = {
  chainId: 84532,
  token: TOKEN,
  custody: CUSTODY,
  balanceOf: async () => 123_400n,
  deposit: async (h) => chain.deposits.get(h) ?? null,
  async payOut(to, units, ref) {
    if (chain.outcome === "refused") throw new IdrxRefused("no");
    if (chain.outcome === "unknown") throw new Error("rpc timed out");
    chain.payouts.push({ to, units, ref });
    chain.minted.add(ref);
    return hash(999);
  },
  minted: async (ref) => chain.minted.has(ref),
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS, undefined, { idrx: gateway });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  chain.deposits.clear();
  chain.minted.clear();
  chain.payouts.length = 0;
  chain.outcome = "ok";
});

/** Makes the account exist, then gives it a bound wallet (the signed binding is tested elsewhere). */
async function withWallet(did: string, wallet: Address | null) {
  await t.call(did, "GET", "/me");
  if (wallet) {
    await t.db
      .update(users)
      .set({ walletAddress: wallet })
      .where(eq(users.privyDid, did));
  }
}
const saldo = async (did: string): Promise<number> =>
  ((await (await t.call(did, "GET", "/wallet")).json()) as { balance: number })
    .balance;

describe("wallet balance and custody", () => {
  it("tells the page where to send IDRX and what the wallet holds", async () => {
    const response = await t.call(
      LENDER,
      "GET",
      `/wallet/idrx?address=${WALLET}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      chainId: 84532,
      token: TOKEN,
      custody: CUSTODY,
      depositTo: CUSTODY,
      balance: "123400",
    });
  });
});

describe("deposit from the wallet", () => {
  it("credits an IDRX transfer into custody once", async () => {
    await withWallet(LENDER, WALLET);
    chain.deposits.set(hash(1), { from: WALLET, units: 500_000_000n });

    const first = await t.call(LENDER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(first.status).toBe(201);
    expect(((await first.json()) as { amount: number }).amount).toBe(5_000_000);
    expect(await saldo(LENDER)).toBe(5_000_000);

    const again = await t.call(LENDER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(again.status).toBe(201);
    expect(await saldo(LENDER)).toBe(5_000_000);
    expect(await t.db.select().from(walletTransfers)).toHaveLength(1);
  });

  it("needs a bound wallet and a transfer the chain knows", async () => {
    await withWallet(LENDER, null);
    chain.deposits.set(hash(1), { from: WALLET, units: 100n });
    const unbound = await t.call(LENDER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(unbound.status).toBe(409);
    expect(await unbound.json()).toEqual({ error: "WALLET_NOT_BOUND" });

    await withWallet(LENDER, WALLET);
    const unknown = await t.call(LENDER, "POST", "/wallet/deposits", {
      txHash: hash(2),
    });
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toEqual({ error: "DEPOSIT_NOT_FOUND" });
  });

  it("refuses a transfer another wallet made, and one already counted for someone else", async () => {
    await withWallet(LENDER, WALLET);
    await withWallet(OTHER, OTHER_WALLET);
    chain.deposits.set(hash(1), { from: WALLET, units: 100_00n });

    const stolen = await t.call(OTHER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(stolen.status).toBe(403);
    expect(await stolen.json()).toEqual({ error: "DEPOSIT_NOT_YOURS" });

    await t.call(LENDER, "POST", "/wallet/deposits", { txHash: hash(1) });
    const replay = await t.call(OTHER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(replay.status).toBe(403);
    expect(await saldo(OTHER)).toBe(0);
  });

  it("refuses dust below one Rupiah", async () => {
    await withWallet(LENDER, WALLET);
    chain.deposits.set(hash(1), { from: WALLET, units: 50n });
    const response = await t.call(LENDER, "POST", "/wallet/deposits", {
      txHash: hash(1),
    });
    expect(response.status).toBe(409);
  });
});

describe("withdraw to the wallet", () => {
  async function fund(amountRp: number) {
    chain.deposits.set(hash(1), {
      from: WALLET,
      units: BigInt(amountRp) * 100n,
    });
    await t.call(LENDER, "POST", "/wallet/deposits", { txHash: hash(1) });
  }

  it("mints the same amount to the bound wallet and takes it from the saldo", async () => {
    await withWallet(LENDER, WALLET);
    await fund(2_000_000);
    const response = await t.call(
      LENDER,
      "POST",
      "/wallet/withdrawals/wallet",
      {
        amount: 500_000,
      },
    );
    expect(response.status).toBe(201);
    expect(((await response.json()) as { status: string }).status).toBe(
      "succeeded",
    );
    expect(chain.payouts).toHaveLength(1);
    expect(chain.payouts[0]).toMatchObject({ to: WALLET, units: 50_000_000n });
    expect(await saldo(LENDER)).toBe(1_500_000);
  });

  it("refuses more than the saldo", async () => {
    await withWallet(LENDER, WALLET);
    await fund(100_000);
    const response = await t.call(
      LENDER,
      "POST",
      "/wallet/withdrawals/wallet",
      {
        amount: 200_000,
      },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "INSUFFICIENT_BALANCE" });
    expect(await saldo(LENDER)).toBe(100_000);
  });

  it("gives the saldo back when the chain refuses", async () => {
    await withWallet(LENDER, WALLET);
    await fund(300_000);
    chain.outcome = "refused";
    const response = await t.call(
      LENDER,
      "POST",
      "/wallet/withdrawals/wallet",
      {
        amount: 100_000,
      },
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "PAYOUT_FAILED" });
    expect(await saldo(LENDER)).toBe(300_000);
  });

  it("holds the saldo when the answer is lost, then settles from the token", async () => {
    await withWallet(LENDER, WALLET);
    await fund(300_000);
    chain.outcome = "unknown";
    const response = await t.call(
      LENDER,
      "POST",
      "/wallet/withdrawals/wallet",
      {
        amount: 100_000,
      },
    );
    expect(((await response.json()) as { status: string }).status).toBe(
      "pending",
    );
    expect(await saldo(LENDER)).toBe(200_000);

    // The mint did happen: reading the wallet again marks it done and keeps the debit.
    const [row] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.kind, "withdraw"));
    if (!row) throw new Error("no withdrawal row");
    const { keccak256, toBytes } = await import("viem");
    chain.minted.add(keccak256(toBytes(row.referenceId)));
    expect(await saldo(LENDER)).toBe(200_000);
    const [after] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.id, row.id));
    expect(after?.status).toBe("succeeded");
  });
});
