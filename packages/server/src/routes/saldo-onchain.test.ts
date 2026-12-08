/**
 * With SALDO_ONCHAIN on, the saldo is the IDRX in the user's Lokartha wallet:
 * /wallet reads the chain, and the ledger is only history. The chain is faked.
 */
import { eq } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { users, walletEntries } from "../db/schema";
import type { IdrxGateway } from "../integrations/idrx";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const LENDER = "did:privy:saldo-onchain";
const SALDO = getAddress("0x5555555555555555555555555555555555555555");
const balances = new Map<Address, bigint>();
const gateway: IdrxGateway = {
  chainId: 84532,
  token: getAddress("0x4444444444444444444444444444444444444444"),
  custody: getAddress("0x2222222222222222222222222222222222222222"),
  balanceOf: async (owner) => balances.get(getAddress(owner)) ?? 0n,
  deposit: async () => null,
  payOut: async () => {
    throw new Error("not used");
  },
  minted: async () => false,
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp({ saldoOnchain: true }, TEST_NOW_MS, undefined, {
    idrx: gateway,
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  balances.clear();
});

const wallet = async () =>
  (await (await t.call(LENDER, "GET", "/wallet")).json()) as {
    balance: number;
    saldoAddress: string | null;
    onchain: boolean;
  };

describe("GET /wallet with the saldo on chain", () => {
  it("is zero, with no address, until the Lokartha wallet is bound", async () => {
    expect(await wallet()).toMatchObject({
      balance: 0,
      saldoAddress: null,
      onchain: true,
    });
  });

  it("reads the IDRX the saldo wallet holds, not the ledger", async () => {
    await t.call(LENDER, "GET", "/me");
    const [user] = await t.db
      .update(users)
      .set({ saldoAddress: SALDO })
      .where(eq(users.privyDid, LENDER))
      .returning({ id: users.id });
    if (!user) throw new Error("no user");
    await t.db
      .insert(walletEntries)
      .values({ userId: user.id, kind: "topup", amount: 999 });
    balances.set(SALDO, 4_060_000_00n);
    expect(await wallet()).toMatchObject({
      balance: 4_060_000,
      saldoAddress: SALDO,
      onchain: true,
    });
  });
});
