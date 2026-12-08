import { buildQris } from "@lokartha/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../test/app";
import { DIRECT_OVERRIDES, giveMoney } from "../test/direct";

const SHOP = buildQris({
  merchantName: "Warung Bu Sri",
  merchantCity: "Bandung",
});

describe("QRIS payment simulation", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp(DIRECT_OVERRIDES);
  });
  afterAll(async () => {
    await t.close();
  });

  const balance = async (did: string) =>
    (
      (await (await t.call(did, "GET", "/wallet")).json()) as {
        balance: number;
      }
    ).balance;

  it("takes the amount from the saldo and names the shop in the history", async () => {
    const did = "did:privy:qris-payer";
    await giveMoney(t, did, 100_000);
    const paid = await t.call(did, "POST", "/wallet/qris-simulasi", {
      payload: SHOP,
      amount: 25_000,
    });
    expect(paid.status).toBe(201);
    expect(await paid.json()).toMatchObject({
      merchantName: "Warung Bu Sri",
      amount: 25_000,
    });
    expect(await balance(did)).toBe(75_000);
    const wallet = (await (await t.call(did, "GET", "/wallet")).json()) as {
      transfers: Array<{ bank: string; accountHolder: string; status: string }>;
    };
    expect(wallet.transfers[0]).toMatchObject({
      bank: "QRIS_SIMULASI",
      accountHolder: "Warung Bu Sri",
      status: "succeeded",
    });
  });

  it("refuses an unreadable code, a wrong amount and too little saldo", async () => {
    const did = "did:privy:qris-short";
    await giveMoney(t, did, 10_000);
    const bad = await t.call(did, "POST", "/wallet/qris-simulasi", {
      payload: "000201hello",
      amount: 5_000,
    });
    expect(bad.status).toBe(422);
    const fixed = buildQris({
      merchantName: "Toko",
      merchantCity: "Solo",
      amount: 7_000,
    });
    expect(
      (
        await t.call(did, "POST", "/wallet/qris-simulasi", {
          payload: fixed,
          amount: 8_000,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.call(did, "POST", "/wallet/qris-simulasi", {
          payload: SHOP,
          amount: 50_000,
        })
      ).status,
    ).toBe(409);
    expect(await balance(did)).toBe(10_000);
  });

  it("is absent when demo tools are off", async () => {
    const off = await testApp({ ...DIRECT_OVERRIDES, demoTools: false });
    try {
      const response = await off.call(
        "did:privy:x",
        "POST",
        "/wallet/qris-simulasi",
        {
          payload: SHOP,
          amount: 1_000,
        },
      );
      expect(response.status).toBe(404);
    } finally {
      await off.close();
    }
  });
});
