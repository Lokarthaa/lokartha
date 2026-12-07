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

const page = {
  id: "inv-1",
  invoice_url: "https://checkout.test/inv-1",
  status: "PENDING",
};

describe("topping up", () => {
  /** Asks for a payment page; answers what the app got and what Xendit was sent. */
  async function start(amount = 500_000, returnUrl?: string) {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.xendit.co/v2/invoices");
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(page);
    });
    const response = await t.call(USER, "POST", "/wallet/topups", {
      amount,
      ...(returnUrl ? { returnUrl } : {}),
    });
    vi.restoreAllMocks();
    expect(response.status).toBe(201);
    const topup = (await response.json()) as {
      id: string;
      paymentUrl: string;
      amount: number;
    };
    return { ...topup, sent: sent[0] ?? {} };
  }
  /** Xendit's callback for a payment page. */
  const report = async (id: string, status: string, token?: string) =>
    xenditWebhook(
      t,
      {
        id: "inv-1",
        external_id: await reference(id),
        status,
        paid_amount: 500_000,
      },
      token,
    );

  it("sends the payer to a page where they choose how to pay", async () => {
    const topup = await start(500_000, "https://lokartha.test/lend");
    expect(topup).toMatchObject({
      paymentUrl: page.invoice_url,
      amount: 500_000,
    });
    expect(topup.sent).toMatchObject({
      amount: 500_000,
      currency: "IDR",
      success_redirect_url: "https://lokartha.test/lend",
      failure_redirect_url: "https://lokartha.test/lend",
    });
    // No method is chosen for them.
    expect(topup.sent).not.toHaveProperty("payment_methods");
    const view = await wallet();
    expect(view).toMatchObject({ balance: 0, topupAvailable: true });
    expect(view.transfers[0]).toMatchObject({
      kind: "topup",
      status: "pending",
      paymentUrl: page.invoice_url,
      qrString: null,
      bank: null,
    });
  });

  it("shows a QRIS code in the app and adds the money once it is paid", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.xendit.co/v3/payment_requests");
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({
        payment_request_id: "pr-qris-1",
        status: "REQUIRES_ACTION",
        actions: [
          {
            type: "PRESENT_TO_CUSTOMER",
            descriptor: "QR_STRING",
            value: "000201QRIS",
          },
        ],
      });
    });
    const response = await t.call(USER, "POST", "/wallet/topups", {
      amount: 250_000,
      method: "qris",
    });
    vi.restoreAllMocks();
    expect(response.status).toBe(201);
    const topup = (await response.json()) as { id: string; qrString: string };
    expect(topup).toMatchObject({
      qrString: "000201QRIS",
      paymentUrl: null,
      accountNumber: null,
    });
    expect(sent[0]).toMatchObject({
      channel_code: "QRIS",
      request_amount: 250_000,
    });
    expect((await wallet()).transfers[0]).toMatchObject({
      status: "pending",
      qrString: "000201QRIS",
    });
    const paid = await xenditWebhook(t, {
      event: "payment.capture",
      data: {
        reference_id: await reference(topup.id),
        status: "SUCCEEDED",
        request_amount: 250_000,
      },
    });
    expect(paid.status).toBe(200);
    expect((await wallet()).balance).toBe(250_000);
  });

  it("asks for a bank when topping up by virtual account", async () => {
    const response = await t.call(USER, "POST", "/wallet/topups", {
      amount: 250_000,
      method: "va",
    });
    expect(response.status).toBe(400);
  });

  it("never sends the payer back to someone else's site", async () => {
    const response = await t.call(USER, "POST", "/wallet/topups", {
      amount: 500_000,
      returnUrl: "https://evil.test/steal",
    });
    expect(response.status).toBe(400);
  });

  it.each(["PAID", "SETTLED"])(
    "adds the money once, however often Xendit reports %s",
    async (status) => {
      const topup = await start();
      expect((await report(topup.id, status)).status).toBe(200);
      expect((await report(topup.id, status)).status).toBe(200);
      const after = await wallet();
      expect(after.balance).toBe(500_000);
      expect(after.entries).toEqual([
        expect.objectContaining({ kind: "topup", amount: 500_000 }),
      ]);
      expect(after.transfers[0]).toMatchObject({
        status: "succeeded",
        paymentUrl: null,
      });
    },
  );

  it("closes a page that expired unpaid", async () => {
    const topup = await start();
    await report(topup.id, "EXPIRED");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ status: "EXPIRED" }),
    );
    const view = await wallet();
    expect(view.balance).toBe(0);
    expect(view.transfers[0]?.status).toBe("failed");
  });

  it("ignores a report without the callback token", async () => {
    const topup = await start();
    expect((await report(topup.id, "PAID", "wrong")).status).toBe(401);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ status: "PENDING" }),
    );
    expect((await wallet()).balance).toBe(0);
  });

  it.each([9_999, 200_000_001, 10_000.5])("refuses %s", async (amount) => {
    const response = await t.call(USER, "POST", "/wallet/topups", { amount });
    expect(response.status).toBe(400);
  });

  it("is marked paid on Xendit's own page, not from the app", async () => {
    const topup = await start();
    const response = await t.call(
      USER,
      "POST",
      `/wallet/topups/${topup.id}/simulate`,
      {},
    );
    expect(response.status).toBe(404);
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

describe("paying a supplier or an e-wallet", () => {
  const send = (body: object) =>
    t.call(USER, "POST", "/wallet/withdrawals", body);
  const gopay = {
    amount: 50_000,
    bank: "GOPAY",
    accountNumber: "081234567890",
    accountHolder: "Toko Grosir Jaya",
  };
  /** Records what was sent to Xendit. */
  function capturePayout() {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "po-1", status: "ACCEPTED" });
    });
    return sent;
  }

  it("sends to an e-wallet by phone number, with the note as description", async () => {
    await giveMoney(t, USER, 100_000);
    const sent = capturePayout();
    const response = await send({ ...gopay, note: "Bayar stok beras" });
    expect(response.status).toBe(201);
    expect(sent[0]).toMatchObject({
      channel_code: "ID_GOPAY",
      amount: 50_000,
      description: "Bayar stok beras",
      channel_properties: {
        account_number: "081234567890",
        account_holder_name: "Toko Grosir Jaya",
      },
    });
    expect((await wallet()).transfers[0]).toMatchObject({
      bank: "GOPAY",
      accountHolder: "Toko Grosir Jaya",
      accountLast4: "7890",
    });
  });

  it.each([
    ["GOPAY", 9_999],
    ["SHOPEEPAY", 7_999],
    ["BSI", 9_999],
    ["DANA", 10_000_001],
  ])(
    "refuses an amount %s cannot take (%i), without calling Xendit",
    async (bank, amount) => {
      await giveMoney(t, USER, 20_000_000);
      const spy = vi.spyOn(globalThis, "fetch");
      const response = await send({
        ...gopay,
        bank,
        amount,
        accountNumber: "081234567890",
      });
      expect(await response.json()).toEqual({ error: "TRANSFER_LIMIT" });
      expect(spy).not.toHaveBeenCalled();
      expect((await wallet()).balance).toBe(20_000_000);
    },
  );

  it.each(["6281234567890", "81234567890", "1234567890", "0812"])(
    "wants an Indonesian mobile number for an e-wallet, not %s",
    async (accountNumber) => {
      await giveMoney(t, USER, 100_000);
      const response = await send({ ...gopay, accountNumber });
      expect(response.status).toBe(400);
    },
  );
});

describe("when the Xendit callback never arrives", () => {
  /** Starts a movement, then answers Xendit's status endpoints as given. */
  async function after(
    kind: "topup" | "withdraw",
    status: Record<string, unknown>,
  ) {
    if (kind === "topup") {
      stubProviders({ "/v2/invoices": page });
      await t.call(USER, "POST", "/wallet/topups", { amount: 500_000 });
    } else {
      await giveMoney(t, USER, 1_000_000);
      stubProviders({ "/v2/payouts": { id: "po-9", status: "ACCEPTED" } });
      await t.call(USER, "POST", "/wallet/withdrawals", {
        amount: 600_000,
        ...bank,
      });
    }
    vi.restoreAllMocks();
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      asked.push(String(url));
      return Response.json(status);
    });
    return asked;
  }

  it("asks Xendit and credits a paid top-up, once", async () => {
    const asked = await after("topup", {
      status: "SETTLED",
      paid_amount: 500_000,
    });
    expect((await wallet()).balance).toBe(500_000);
    expect((await wallet()).balance).toBe(500_000);
    expect(asked).toEqual(["https://api.xendit.co/v2/invoices/inv-1"]);
    expect((await wallet()).transfers[0]?.status).toBe("succeeded");
  });

  it.each(["EXPIRED"])(
    "closes a top-up that ended as %s without adding money",
    async (status) => {
      await after("topup", { status });
      const view = await wallet();
      expect(view.balance).toBe(0);
      expect(view.transfers[0]?.status).toBe("failed");
    },
  );

  it("marks a delivered transfer", async () => {
    await after("withdraw", { status: "SUCCEEDED" });
    const view = await wallet();
    expect(view.transfers[0]?.status).toBe("succeeded");
    expect(view.balance).toBe(400_000);
  });

  it("returns the money of a failed transfer", async () => {
    await after("withdraw", {
      status: "FAILED",
      failure_code: "INVALID_DESTINATION",
    });
    const view = await wallet();
    expect(view.balance).toBe(1_000_000);
    expect(view.transfers[0]?.status).toBe("failed");
  });

  it("still shows the saldo when Xendit cannot be reached", async () => {
    await after("withdraw", { status: "ACCEPTED" });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect((await wallet()).balance).toBe(400_000);
  });
});

describe("when Xendit's answer to a transfer is lost", () => {
  /** Asks to send Rp600.000 of Rp1.000.000 while Xendit answers as given. */
  async function lost(answer: () => Promise<Response>) {
    await giveMoney(t, USER, 1_000_000);
    vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    const response = await t.call(USER, "POST", "/wallet/withdrawals", {
      amount: 600_000,
      ...bank,
    });
    vi.restoreAllMocks();
    return response;
  }
  const timeout = () =>
    Promise.reject(new DOMException("slow", "TimeoutError"));

  /** What Xendit lists under the transfer's reference id. */
  function listed(rows: unknown[]) {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      asked.push(String(url));
      return Response.json({ has_more: false, data: rows });
    });
    return asked;
  }
  const anHourAgo = () =>
    t.admin
      .update(walletTransfers)
      .set({ createdAt: new Date(Date.parse("2020-01-01T00:00:00Z")) });

  it.each([
    ["times out", timeout],
    ["fails on its side", async () => Response.json({}, { status: 500 })],
    [
      "calls it a duplicate",
      async () =>
        Response.json({ error_code: "DUPLICATE_ERROR" }, { status: 409 }),
    ],
  ])("keeps the money held when Xendit %s", async (_, answer) => {
    const response = await lost(answer);
    expect([response.status, await response.json()]).toMatchObject([
      201,
      { status: "pending" },
    ]);
    listed([]);
    const view = await wallet();
    expect(view.balance).toBe(400_000);
    expect(view.transfers[0]?.status).toBe("pending");
  });

  it("finds the payout by its reference and settles it", async () => {
    const response = await lost(timeout);
    const { id } = (await response.json()) as { id: string };
    const ref = await reference(id);
    const asked = listed([
      { id: "po-7", status: "SUCCEEDED", reference_id: ref },
    ]);
    const view = await wallet();
    expect(asked).toEqual([
      `https://api.xendit.co/v2/payouts?reference_id=${ref}`,
    ]);
    expect(view.transfers[0]?.status).toBe("succeeded");
    expect(view.balance).toBe(400_000);
  });

  it("returns the money once Xendit still knows nothing after an hour", async () => {
    await lost(timeout);
    await anHourAgo();
    listed([]);
    expect((await wallet()).balance).toBe(1_000_000);
    const view = await wallet();
    expect(view.balance).toBe(1_000_000);
    expect(view.transfers[0]?.status).toBe("failed");
  });

  it("holds the money while Xendit cannot be asked, however long", async () => {
    await lost(timeout);
    await anHourAgo();
    vi.spyOn(globalThis, "fetch").mockImplementation(timeout);
    expect((await wallet()).balance).toBe(400_000);
  });
});
