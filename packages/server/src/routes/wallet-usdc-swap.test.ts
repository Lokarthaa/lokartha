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

const state = {
  /** The swap's rate in MockIDRX units per USDC: Rp16,000. */
  rate: 1_600_000n,
  /** Whether reading the swap's rate fails. */
  rateFails: false,
  submitted: [] as SignedAuthorization[],
};
const gateway: UsdcGateway = {
  chainId: 84532,
  token: USDC_CONTRACT,
  treasury: TREASURY,
  swap: {
    address: SWAP,
    rate: async () => {
      if (state.rateFails) throw new Error("rpc down");
      return state.rate;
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
  state.submitted = [];
  state.rateFails = false;
  // The public price feed must not be asked at all.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("the swap's rate must be used, not the price feed");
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
  it("quotes the Rupiah at the swap's rate", async () => {
    const [status, body] = await quote(10_000_000);
    expect(status).toBe(200);
    expect(body.idrPerUsdc).toBe(16_000);
    expect(body.idr).toBe(160_000);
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
    // Rp160,000 is 16,000,000 MockIDRX units (2 decimals).
    expect(sent?.minIdrxOut).toBe(16_000_000n);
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

  it("answers that the rate is unavailable when the swap cannot be read", async () => {
    state.rateFails = true;
    const response = await t.call(USER, "POST", "/wallet/usdc/quotes", {
      from: lender.address,
      units: 10_000_000,
    });
    expect(response.status).toBe(503);
  });
});
