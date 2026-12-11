/**
 * Funding a loan with USDC in one step: the lender signs for the Rupiah they
 * are short of, the server swaps it into the saldo and funds the loan. The
 * chain is faked; signatures are real.
 */
import { eq } from "drizzle-orm";
import type { Hex, TypedDataDefinition } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
import { directLoans, walletTransfers } from "../db/schema";
import type { SignedAuthorization, UsdcGateway } from "../integrations/usdc";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
  proveIncome,
  verifyIdentity,
} from "../test/direct";

const NOW_S = Math.floor(TEST_NOW_MS / 1000);
const wallet = privateKeyToAccount(generatePrivateKey());
/** Circle's USDC on Base Sepolia, a public contract. */
const USDC_CONTRACT = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const HASH = `0x${"cd".repeat(32)}` as Hex;
const WARUNG = "did:privy:warung";
const LENDER = "did:privy:lender";

const chain = {
  balance: 1_000_000_000n,
  receipt: "success" as "success" | "reverted" | null,
  submitted: [] as SignedAuthorization[],
  /** Runs while the swap is being sent: another lender gets in first. */
  onSubmit: null as (() => Promise<void>) | null,
};
const gateway: UsdcGateway = {
  chainId: 84532,
  token: USDC_CONTRACT,
  treasury: "0x2222222222222222222222222222222222222222",
  balanceOf: async () => chain.balance,
  async submit(authorization, record) {
    await record(HASH);
    chain.submitted.push(authorization);
    await chain.onSubmit?.();
  },
  receipt: async () => chain.receipt,
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp(DIRECT_OVERRIDES, TEST_NOW_MS, undefined, {
    usdc: gateway,
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  Object.assign(chain, {
    balance: 1_000_000_000n,
    receipt: "success",
    submitted: [],
    onSubmit: null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A request that passed its income check and waits for lenders. */
async function listed(): Promise<string> {
  await verifyIdentity(t, WARUNG);
  const response = await t.call(WARUNG, "POST", "/direct-loans", {
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount: 5_000_000,
    termMonths: 4,
  });
  expect(response.status).toBe(201);
  const { id } = (await response.json()) as { id: string };
  await proveIncome(t, id);
  await demoIdentity(t, LENDER);
  // From here on the only outside call is the rate.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      "usd-coin": { idr: 16_000, last_updated_at: NOW_S - 30 },
    }),
  );
  return id;
}

interface Quote {
  units: number;
  idr: number;
  validBefore: number;
  typedData: TypedDataDefinition & {
    types: Record<string, Array<{ name: string; type: string }>>;
    message: Record<string, string>;
  };
}

async function signedQuote(id: string, amount: number) {
  const response = await t.call(
    LENDER,
    "POST",
    `/direct-loans/${id}/fund-usdc/quote`,
    { from: wallet.address, amount },
  );
  expect(response.status).toBe(200);
  const quote = (await response.json()) as Quote;
  const { domain, types, primaryType, message } = quote.typedData;
  const { EIP712Domain: _, ...rest } = types;
  const signature = await wallet.signTypedData({
    domain,
    types: rest,
    primaryType,
    message,
  });
  return {
    from: wallet.address,
    units: quote.units,
    idr: quote.idr,
    validBefore: quote.validBefore,
    signature,
  };
}

/** Funds at 9% unless the body names another rate. */
const fundUsdc = (id: string, body: object) =>
  t.call(LENDER, "POST", `/direct-loans/${id}/fund-usdc`, {
    aprBps: 900,
    ...body,
    riskAccepted: true,
  });

const saldo = async () =>
  (
    (await (await t.call(LENDER, "GET", "/wallet")).json()) as {
      balance: number;
    }
  ).balance;

describe("funding a loan with USDC", () => {
  it("swaps what the lender is short of and funds the loan in one step", async () => {
    const id = await listed();
    const terms = await signedQuote(id, 1_000_000);
    // 1,000,000 Rupiah at 16,000 per USDC: 62.5 USDC.
    expect(terms.units).toBe(62_500_000);
    expect(terms.idr).toBe(1_000_000);

    const response = await fundUsdc(id, { ...terms, amount: 1_000_000 });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      loan: { myShare: number };
    };
    expect(body.status).toBe("funded");
    expect(body.loan.myShare).toBe(1_000_000);
    expect(chain.submitted).toHaveLength(1);
    expect(await saldo()).toBe(0);
  });

  it("swaps only the part the saldo does not cover", async () => {
    const id = await listed();
    await giveMoney(t, LENDER, 600_000);
    const terms = await signedQuote(id, 1_000_000);
    expect(terms.idr).toBe(400_000);
    const response = await fundUsdc(id, { ...terms, amount: 1_000_000 });
    expect(response.status).toBe(200);
    expect(await saldo()).toBe(0);
  });

  it("funds once for one signature", async () => {
    const id = await listed();
    const terms = await signedQuote(id, 1_000_000);
    expect((await fundUsdc(id, { ...terms, amount: 1_000_000 })).status).toBe(
      200,
    );
    await giveMoney(t, LENDER, 1_000_000);
    const again = await fundUsdc(id, { ...terms, amount: 1_000_000 });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "QUOTE_USED" });
    expect(chain.submitted).toHaveLength(1);
  });

  it("moves no USDC for a loan that cannot take the amount", async () => {
    const id = await listed();
    const terms = await signedQuote(id, 1_000_000);
    const response = await fundUsdc(id, { ...terms, amount: 9_000_000 });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "FUNDING_EXCEEDED" });
    expect(chain.submitted).toHaveLength(0);
  });

  describe("the rate of the share", () => {
    it.each([
      ["below the range", { aprBps: 700 }],
      ["above the range", { aprBps: 1_201 }],
      ["a fraction", { aprBps: 900.5 }],
    ])("moves no USDC for a first share %s", async (_name, rate) => {
      const id = await listed();
      const terms = await signedQuote(id, 1_000_000);
      const response = await fundUsdc(id, {
        ...terms,
        ...rate,
        amount: 1_000_000,
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "RATE_OUT_OF_RANGE" });
      expect(chain.submitted).toHaveLength(0);
      expect(await saldo()).toBe(0);
    });

    it("moves no USDC for a first share that names no rate", async () => {
      const id = await listed();
      const terms = await signedQuote(id, 1_000_000);
      const response = await t.call(
        LENDER,
        "POST",
        `/direct-loans/${id}/fund-usdc`,
        { ...terms, amount: 1_000_000, riskAccepted: true },
      );
      expect(response.status).toBe(422);
      expect(chain.submitted).toHaveLength(0);
    });

    it("keeps the swapped Rupiah in the saldo when the rate is fixed meanwhile", async () => {
      const id = await listed();
      const terms = await signedQuote(id, 1_000_000);
      // The rate was free when the swap began; another lender fixes 10% during it.
      chain.onSubmit = async () => {
        await t.admin
          .update(directLoans)
          .set({ aprBps: 1_000 })
          .where(eq(directLoans.id, id));
      };
      const response = await fundUsdc(id, {
        ...terms,
        aprBps: 900,
        amount: 1_000_000,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "USDC_KEPT_IN_SALDO" });
      expect(chain.submitted).toHaveLength(1);
      expect(await saldo()).toBe(1_000_000);
      const [row] = await t.admin
        .select()
        .from(directLoans)
        .where(eq(directLoans.id, id));
      expect(row?.aprBps).toBe(1_000);
    });

    it("moves no USDC for a rate other than the one the loan was fixed at", async () => {
      const id = await listed();
      const first = await signedQuote(id, 1_000_000);
      expect(
        (await fundUsdc(id, { ...first, aprBps: 900, amount: 1_000_000 }))
          .status,
      ).toBe(200);
      expect(chain.submitted).toHaveLength(1);

      const later = await signedQuote(id, 1_000_000);
      const response = await fundUsdc(id, {
        ...later,
        aprBps: 1_000,
        amount: 1_000_000,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "RATE_MISMATCH" });
      // The first swap was the only one that happened.
      expect(chain.submitted).toHaveLength(1);
      expect(await saldo()).toBe(0);
    });
  });

  it("tells the lender when the swap failed and funds nothing", async () => {
    const id = await listed();
    chain.receipt = "reverted";
    const terms = await signedQuote(id, 1_000_000);
    const response = await fundUsdc(id, { ...terms, amount: 1_000_000 });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "USDC_SWAP_FAILED" });
    const [row] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.providerId, HASH));
    expect(row?.status).toBe("failed");
  });

  it("refuses a lender without the risk agreement before anything moves", async () => {
    const id = await listed();
    const terms = await signedQuote(id, 1_000_000);
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${id}/fund-usdc`,
      { ...terms, amount: 1_000_000 },
    );
    expect(response.status).toBe(400);
    expect(chain.submitted).toHaveLength(0);
  });
});
