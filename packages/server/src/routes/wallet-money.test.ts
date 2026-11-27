/** Level 1 money: top up by QRIS (on-ramp) and withdraw to a bank (off-ramp), through Xendit. */
import { eq } from "drizzle-orm";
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
import { type TestApp, testApp } from "../test/app";
import {
  DIRECT_OVERRIDES,
  giveMoney,
  stubProviders,
  xenditWebhook,
} from "../test/direct";

let t: TestApp;
beforeAll(async () => {
  t = await testApp(DIRECT_OVERRIDES);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const USER = "did:privy:investor";

interface Wallet {
  balance: number;
  topupAvailable: boolean;
  entries: Array<{ kind: string; amount: number }>;
  transfers: Array<{
    id: string;
    kind: string;
    status: string;
    amount: number;
    qrString: string | null;
    accountLast4: string | null;
  }>;
}

const wallet = async (did = USER): Promise<Wallet> =>
  (await (await t.call(did, "GET", "/wallet")).json()) as Wallet;

const qris = {
  payment_request_id: "pr-1",
  status: "REQUIRES_ACTION",
  actions: [
    { type: "PRESENT_TO_CUSTOMER", descriptor: "QR_STRING", value: "000201QR" },
  ],
};
const bank = {
  bank: "BCA",
  accountNumber: "1234567890",
  accountHolder: "Sari",
};

async function reference(id: string): Promise<string> {
  const [row] = await t.db
    .select()
    .from(walletTransfers)
    .where(eq(walletTransfers.id, id));
  return row?.referenceId ?? "";
}

describe("topping up", () => {
  async function start(amount = 500_000) {
    stubProviders({ "/v3/payment_requests": qris });
    const response = await t.call(USER, "POST", "/wallet/topups", { amount });
    expect(response.status).toBe(201);
    return (await response.json()) as {
      id: string;
      qrString: string;
      amount: number;
    };
  }

  it("shows a QRIS code and adds nothing until it is paid", async () => {
    const topup = await start();
    expect(topup).toMatchObject({ qrString: "000201QR", amount: 500_000 });
    expect(await wallet()).toMatchObject({ balance: 0, topupAvailable: true });
    expect((await wallet()).transfers[0]).toMatchObject({
      kind: "topup",
      status: "pending",
    });
  });

  it("adds the money once, however often Xendit reports it", async () => {
    const topup = await start();
    const paid = {
      event: "payment.capture",
      data: {
        reference_id: await reference(topup.id),
        status: "SUCCEEDED",
        captures: [{ capture_amount: 500_000 }],
      },
    };
    expect((await xenditWebhook(t, paid)).status).toBe(200);
    expect((await xenditWebhook(t, paid)).status).toBe(200);
    const after = await wallet();
    expect(after.balance).toBe(500_000);
    expect(after.entries).toEqual([
      expect.objectContaining({ kind: "topup", amount: 500_000 }),
    ]);
    expect(after.transfers[0]?.status).toBe("succeeded");
  });

  it("ignores a report without the callback token", async () => {
    const topup = await start();
    const response = await xenditWebhook(
      t,
      {
        event: "payment.capture",
        data: {
          reference_id: await reference(topup.id),
          status: "SUCCEEDED",
          request_amount: 500_000,
        },
      },
      "wrong",
    );
    expect(response.status).toBe(401);
    expect((await wallet()).balance).toBe(0);
  });

  it.each([9_999, 25_000_001, 10_000.5])("refuses %s", async (amount) => {
    const response = await t.call(USER, "POST", "/wallet/topups", { amount });
    expect(response.status).toBe(400);
  });

  it("can mark a test-mode code as paid through Xendit", async () => {
    const topup = await start();
    stubProviders({ "/simulate": { status: "PENDING" } });
    const response = await t.call(
      USER,
      "POST",
      `/wallet/topups/${topup.id}/simulate`,
      {},
    );
    expect(response.status).toBe(200);
    const other = await t.call(
      "did:privy:other",
      "POST",
      `/wallet/topups/${topup.id}/simulate`,
      {},
    );
    expect(other.status).toBe(404);
  });
});

describe("withdrawing", () => {
  const withdraw = (amount: number) =>
    t.call(USER, "POST", "/wallet/withdrawals", { amount, ...bank });

  it("takes the money out at once and sends it to the bank", async () => {
    await giveMoney(t, USER, 1_000_000);
    stubProviders({ "/v2/payouts": { id: "po-1", status: "ACCEPTED" } });
    expect((await withdraw(600_000)).status).toBe(201);
    const after = await wallet();
    expect(after.balance).toBe(400_000);
    expect(after.transfers[0]).toMatchObject({
      kind: "withdraw",
      status: "pending",
      accountLast4: "7890",
    });
    expect(JSON.stringify(after)).not.toContain("1234567890");
  });

  it("refuses more than the balance, without calling Xendit", async () => {
    await giveMoney(t, USER, 100_000);
    const spy = vi.spyOn(globalThis, "fetch");
    const response = await withdraw(100_001);
    expect(await response.json()).toEqual({ error: "INSUFFICIENT_BALANCE" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("gives the money back when Xendit refuses the payout", async () => {
    await giveMoney(t, USER, 1_000_000);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error_code: "INVALID_DESTINATION" }, { status: 400 }),
    );
    const response = await withdraw(600_000);
    expect(await response.json()).toEqual({ error: "PAYOUT_FAILED" });
    const after = await wallet();
    expect(after.balance).toBe(1_000_000);
    expect(after.transfers[0]?.status).toBe("failed");
  });

  it("gives the money back once when the payout later fails", async () => {
    await giveMoney(t, USER, 1_000_000);
    stubProviders({ "/v2/payouts": { id: "po-1", status: "ACCEPTED" } });
    await withdraw(600_000);
    const id = (await wallet()).transfers[0]?.id ?? "";
    const failed = {
      event: "payout.failed",
      data: {
        reference_id: await reference(id),
        status: "FAILED",
        failure_code: "REJECTED_BY_CHANNEL",
      },
    };
    await xenditWebhook(t, failed);
    await xenditWebhook(t, failed);
    expect((await wallet()).balance).toBe(1_000_000);
  });

  it("marks a completed payout", async () => {
    await giveMoney(t, USER, 1_000_000);
    stubProviders({ "/v2/payouts": { id: "po-1", status: "ACCEPTED" } });
    await withdraw(600_000);
    const id = (await wallet()).transfers[0]?.id ?? "";
    await xenditWebhook(t, {
      event: "payout.succeeded",
      data: { reference_id: await reference(id), status: "SUCCEEDED" },
    });
    expect((await wallet()).transfers[0]?.status).toBe("succeeded");
    expect((await wallet()).balance).toBe(400_000);
  });
});
