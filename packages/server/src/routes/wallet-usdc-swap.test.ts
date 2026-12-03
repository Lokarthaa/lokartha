/**
 * Level 1 money from USDC when the swap contract is configured: the lender signs a receive-authorization to the
 * swap, the Rupiah comes from the swap's own rate and not from CoinGecko, and the swap is told the least it may pay.
 * The chain is the boundary and is faked; signatures are real.
 */

import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SignedAuthorization, UsdcGateway } from "../integrations/usdc";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const lender = privateKeyToAccount(generatePrivateKey());
const USDC_CONTRACT = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const TREASURY = "0x2222222222222222222222222222222222222222";
const SWAP = "0x3333333333333333333333333333333333333333";
const HASH = `0x${"ab".repeat(32)}` as const;
const USER = "did:privy:lender";

const NOW_S = Math.floor(TEST_NOW_MS / 1000);
/** What CoinGecko says, in Rupiah per USDC: 1,838,562 MockIDRX units. */
const MARKET_IDR = 18_385.62;

const state = {
  /** The swap's rate in MockIDRX units per USDC, and when it was set. */
  rate: 1_838_562n,
  updatedAt: NOW_S - 30,
  /** Whether reading the swap fails. */
  readFails: false,
  /** Whether the market price can be had. */
  marketUp: true,
  updates: [] as bigint[],
  submitted: [] as SignedAuthorization[],
};
const gateway: UsdcGateway = {
  chainId: 84532,
  token: USDC_CONTRACT,
  treasury: TREASURY,
  swap: {
    address: SWAP,
    read: async () => {
      if (state.readFails) throw new Error("rpc down");
      return { rate: state.rate, updatedAt: state.updatedAt };
    },
    update: async (rate) => {
      state.updates.push(rate);
      state.rate = rate;
      state.updatedAt = NOW_S;
    },
  },
  balanceOf: async () => 100_000_000n,
  async submit(authorization, record) {
    await record(HASH);
    state.submitted.push(authorization);
  },
  receipt: async () => "success",
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS, undefined, { usdc: gateway });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  Object.assign(state, {
    rate: 1_838_562n,
    updatedAt: NOW_S - 30,
    readFails: false,
    marketUp: true,
    updates: [],
    submitted: [],
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    if (!state.marketUp) throw new Error("offline");
    return Response.json({
      "usd-coin": { idr: MARKET_IDR, last_updated_at: NOW_S - 30 },
    });
  });
});

interface Quote {
  idr: number;
  idrPerUsdc: number;
  validBefore: number;
  typedData: {
    domain: Record<string, unknown>;
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, string>;
  };
}

async function quote(units: number) {
  const response = await t.call(USER, "POST", "/wallet/usdc/quotes", {
    from: lender.address,
    units,
  });
  return [response.status, (await response.json()) as Quote] as const;
}

describe("a USDC top-up through the swap", () => {
  it("quotes the Rupiah at the swap's rate and leaves a close rate alone", async () => {
    state.rate = 1_838_000n; // 0.03% off the market, 30 seconds old
    const [status, body] = await quote(10_000_000);
    expect(status).toBe(200);
    expect(body.idrPerUsdc).toBe(18_380);
    expect(body.idr).toBe(183_800);
    expect(state.updates).toEqual([]);
  });

  it("pushes the market rate in when the swap has drifted", async () => {
    state.rate = 1_700_000n;
    const [, body] = await quote(10_000_000);
    expect(state.updates).toEqual([1_838_562n]);
    expect(body.idrPerUsdc).toBeCloseTo(MARKET_IDR, 2);
    expect(body.idr).toBe(183_856);
  });

  it("moves a far-off rate in steps no bigger than the contract allows", async () => {
    state.rate = 1_000_000n;
    await quote(10_000_000);
    // 9.5% of 1,000,000 is 95,000: inside the contract's 10% step.
    expect(state.updates).toEqual([1_095_000n]);
  });

  it("refreshes an old rate even when it has not drifted", async () => {
    state.updatedAt = NOW_S - 700;
    await quote(10_000_000);
    expect(state.updates).toEqual([1_838_562n]);
  });

  // The price source remembers its last answer for a minute, so these use an app that has not asked yet.
  it("keeps the swap's rate when the market price is down but the rate is fresh", async () => {
    state.marketUp = false;
    state.rate = 1_700_000n;
    const own = await testApp({}, TEST_NOW_MS, undefined, { usdc: gateway });
    try {
      const response = await own.call(USER, "POST", "/wallet/usdc/quotes", {
        from: lender.address,
        units: 10_000_000,
      });
      expect(response.status).toBe(200);
      expect(((await response.json()) as Quote).idrPerUsdc).toBe(17_000);
      expect(state.updates).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it("refuses a quote when the market is down and the swap's rate is too old", async () => {
    state.marketUp = false;
    state.updatedAt = NOW_S - 4_000;
    const own = await testApp({}, TEST_NOW_MS, undefined, { usdc: gateway });
    try {
      const response = await own.call(USER, "POST", "/wallet/usdc/quotes", {
        from: lender.address,
        units: 10_000_000,
      });
      expect(response.status).toBe(503);
    } finally {
      await own.close();
    }
  });

  it("answers that the rate is unavailable when the swap cannot be read", async () => {
    state.readFails = true;
    const [status] = await quote(10_000_000);
    expect(status).toBe(503);
  });

  it("asks for a receive-authorization to the swap, listing only that type", async () => {
    const [, body] = await quote(10_000_000);
    expect(body.typedData.primaryType).toBe("ReceiveWithAuthorization");
    expect(String(body.typedData.message.to).toLowerCase()).toBe(SWAP);
    expect(Object.keys(body.typedData.types).sort()).toEqual([
      "EIP712Domain",
      "ReceiveWithAuthorization",
    ]);
  });

  it("sends the signed message to the swap with the quoted Rupiah as the minimum", async () => {
    const units = 10_000_000;
    const [, body] = await quote(units);
    const { domain, types, primaryType, message } = body.typedData;
    const { EIP712Domain: _, ...rest } = types;
    const signature = await lender.signTypedData({
      domain,
      types: rest,
      primaryType,
      message,
    });

    const response = await t.call(USER, "POST", "/wallet/usdc/swaps", {
      from: lender.address,
      units,
      idr: body.idr,
      validBefore: body.validBefore,
      signature,
    });
    expect(response.status).toBeLessThan(300);

    expect(state.submitted).toHaveLength(1);
    const sent = state.submitted[0];
    // 183,856 Rupiah is 18,385,600 MockIDRX units (2 decimals).
    expect(sent?.minIdrxOut).toBe(18_385_600n);
    expect(sent?.value).toBe(BigInt(units));
    expect(
      await verifyTypedData({
        domain,
        types: rest,
        primaryType,
        message,
        address: lender.address,
        signature,
      }),
    ).toBe(true);
  });
});
