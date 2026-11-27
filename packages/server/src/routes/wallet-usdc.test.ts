/**
 * Level 1 money from USDC: the lender signs a transfer, the server submits it,
 * and the saldo grows by the Rupiah quoted at the live rate. The chain is the
 * boundary here and is faked; signatures are real.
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
import { walletTransfers } from "../db/schema";
import type { SignedAuthorization, UsdcGateway } from "../integrations/usdc";
import { settleSwap } from "../services/usdc";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const NOW_S = Math.floor(TEST_NOW_MS / 1000);
const lender = privateKeyToAccount(generatePrivateKey());
const USDC_CONTRACT = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const TREASURY = "0x2222222222222222222222222222222222222222";
const HASH = `0x${"ab".repeat(32)}` as Hex;

const chain = {
  balance: 100_000_000n,
  receipt: "success" as "success" | "reverted" | null,
  sendFails: false,
  submitted: [] as SignedAuthorization[],
  /** Whether each receipt question was willing to wait. */
  waits: [] as boolean[],
};
const gateway: UsdcGateway = {
  chainId: 84532,
  token: USDC_CONTRACT,
  treasury: TREASURY,
  balanceOf: async () => chain.balance,
  async submit(authorization, record) {
    await record(HASH);
    if (chain.sendFails) throw new Error("rpc timed out");
    chain.submitted.push(authorization);
  },
  receipt: async (_, options) => {
    chain.waits.push(options?.wait ?? false);
    return chain.receipt;
  },
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS, undefined, { usdc: gateway });
});
afterAll(async () => {
  await t.close();
});

/** What the rate source answers; null means it cannot be reached. */
let rate: { idr: number; last_updated_at: number } | null;
beforeEach(async () => {
  await t.reset();
  Object.assign(chain, {
    balance: 100_000_000n,
    receipt: "success",
    sendFails: false,
    submitted: [],
    waits: [],
  });
  rate = { idr: 18_385.62, last_updated_at: NOW_S - 30 };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    if (!rate) throw new Error("offline");
    return Response.json({ "usd-coin": rate });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const USER = "did:privy:lender";
/** The fields these tests read from any of the answers. */
interface Body {
  id: string;
  status: string;
  idr: number;
  validBefore: number;
  balance: number;
  transfers: Array<Record<string, unknown>>;
  typedData: TypedDataDefinition & {
    types: Record<string, Array<{ name: string; type: string }>>;
    message: Record<string, string>;
  };
}
const json = async (response: Response) =>
  [response.status, (await response.json()) as Body] as const;
const saldo = async (did = USER) =>
  (await json(await t.call(did, "GET", "/wallet")))[1];

async function quote(units = 10_000_000) {
  return json(
    await t.call(USER, "POST", "/wallet/usdc/quotes", {
      from: lender.address,
      units,
    }),
  );
}

async function signed(units = 10_000_000) {
  const [status, body] = await quote(units);
  expect(status).toBe(200);
  const { domain, types, primaryType, message } = body.typedData;
  const { EIP712Domain: _, ...rest } = types;
  const signature = await lender.signTypedData({
    domain,
    types: rest,
    primaryType,
    message,
  });
  return {
    from: lender.address,
    units,
    idr: body.idr as number,
    validBefore: body.validBefore as number,
    signature,
  };
}

const swap = async (body: unknown, did = USER) =>
  json(await t.call(did, "POST", "/wallet/usdc/swaps", body));

describe("the live rate", () => {
  // Each case gets its own app: a fresh rate may be remembered for a minute.
  async function info(answer: typeof rate) {
    rate = answer;
    const own = await testApp({}, TEST_NOW_MS, undefined, { usdc: gateway });
    const result = await json(
      await own.call(USER, "GET", `/wallet/usdc?from=${lender.address}`),
    );
    await own.close();
    return result;
  }

  it("is shown with what the lender holds", async () => {
    const [status, body] = await info({
      idr: 18_385.62,
      last_updated_at: NOW_S - 30,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      idrPerUsdc: 18_385.62,
      chainId: 84532,
      balance: "100000000",
    });
  });

  it.each([
    ["cannot be reached", null],
    [
      "is more than an hour old",
      { idr: 18_000, last_updated_at: NOW_S - 3_601 },
    ],
    ["is implausible", { idr: 18, last_updated_at: NOW_S }],
  ])("is refused when it %s", async (_, answer) => {
    expect(await info(answer)).toEqual([503, { error: "RATE_UNAVAILABLE" }]);
  });
});

describe("quoting", () => {
  it("converts at the live rate into a transfer to the treasury", async () => {
    const [, body] = await quote();
    expect(body.idr).toBe(183_856);
    expect(body.validBefore).toBe(NOW_S + 600);
    expect(body.typedData.message).toMatchObject({
      from: lender.address,
      to: TREASURY,
      value: "10000000",
    });
    expect(body.typedData.domain).toEqual({
      name: "USDC",
      version: "2",
      chainId: 84532,
      verifyingContract: USDC_CONTRACT,
    });
  });

  it.each([100_000, 2_000_000_000])(
    "refuses an amount outside the saldo limits (%i units)",
    async (units) => {
      expect(await quote(units)).toEqual([422, { error: "TRANSFER_LIMIT" }]);
    },
  );
});

describe("swapping", () => {
  it("moves the USDC and credits the quoted Rupiah once", async () => {
    const body = await signed();
    expect((await swap(body))[1]).toMatchObject({ status: "succeeded" });
    expect((await swap(body))[1]).toMatchObject({ status: "succeeded" });
    expect(chain.submitted).toHaveLength(1);
    expect(chain.submitted[0]).toMatchObject({
      from: lender.address,
      value: 10_000_000n,
    });
    const view = await saldo();
    expect(view.balance).toBe(183_856);
    expect(view.transfers).toMatchObject([
      { kind: "topup", bank: "USDC", status: "succeeded" },
    ]);
  });

  it.each([
    ["a larger Rupiah amount", { idr: 999_999 }],
    ["a larger USDC amount", { units: 20_000_000 }],
  ])("rejects a signature reused for %s", async (_, change) => {
    const body = { ...(await signed()), ...change };
    expect(await swap(body)).toEqual([422, { error: "INVALID_SIGNATURE" }]);
    expect(chain.submitted).toEqual([]);
  });

  it("does not let another account claim a signed transfer", async () => {
    expect(await swap(await signed(), "did:privy:thief")).toEqual([
      422,
      { error: "INVALID_SIGNATURE" },
    ]);
  });

  it("rejects an expired quote", async () => {
    const body = { ...(await signed()), validBefore: NOW_S - 1 };
    expect(await swap(body)).toEqual([409, { error: "QUOTE_EXPIRED" }]);
  });

  it("says when the USDC is not enough", async () => {
    const body = await signed();
    chain.balance = 1n;
    expect(await swap(body)).toEqual([409, { error: "INSUFFICIENT_USDC" }]);
    expect((await saldo()).transfers).toEqual([]);
  });

  it("waits for the chain, then credits on a later read", async () => {
    chain.receipt = null;
    expect((await swap(await signed()))[1]).toMatchObject({
      status: "pending",
    });
    expect((await saldo()).balance).toBe(0);
    chain.receipt = "success";
    expect((await saldo()).balance).toBe(183_856);
    expect((await saldo()).balance).toBe(183_856);
  });

  it("keeps a send that timed out pending instead of losing it", async () => {
    chain.sendFails = true;
    chain.receipt = null;
    expect((await swap(await signed()))[1]).toMatchObject({
      status: "pending",
    });
  });

  it("adds nothing when the transfer is reverted", async () => {
    chain.receipt = "reverted";
    expect((await swap(await signed()))[1]).toMatchObject({ status: "failed" });
    expect((await saldo()).balance).toBe(0);
  });

  it("gives up on a transfer the chain never saw after an hour", async () => {
    chain.receipt = null;
    const [, body] = await swap(await signed());
    await t.db
      .update(walletTransfers)
      .set({ createdAt: new Date(TEST_NOW_MS - 3_601_000) })
      .where(eq(walletTransfers.id, body.id));
    expect((await saldo()).transfers).toMatchObject([{ status: "failed" }]);
  });
});

describe("checking a swap again", () => {
  it("waits for the chain after sending, never while reading the saldo", async () => {
    chain.receipt = null;
    await swap(await signed());
    await saldo();
    expect(chain.waits).toEqual([true, false]);
  });

  it("does not undo a swap that another check already credited", async () => {
    chain.receipt = null;
    const [, body] = await swap(await signed());
    const [stale] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.id, body.id));
    chain.receipt = "success";
    await saldo();
    // A slower check, started earlier, still sees nothing an hour on.
    chain.receipt = null;
    await settleSwap(
      t.db,
      gateway,
      stale as NonNullable<typeof stale>,
      TEST_NOW_MS + 3_601_000,
    );
    const view = await saldo();
    expect(view.balance).toBe(183_856);
    expect(view.transfers).toMatchObject([{ status: "succeeded" }]);
  });
});

describe("without a USDC network", () => {
  it("says the swap is unavailable", async () => {
    const own = await testApp();
    expect(await json(await own.call(USER, "GET", "/wallet/usdc"))).toEqual([
      409,
      { error: "USDC_UNAVAILABLE" },
    ]);
    await own.close();
  });
});
