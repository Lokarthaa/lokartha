import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../test/app";
import { DIRECT_OVERRIDES } from "../test/direct";

const request = {
  businessName: "Warung Bu Sari",
  purpose: "Tambah stok dagangan",
  amount: 5_000_000,
  tenorDays: 28,
};

describe("demo identity", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp(DIRECT_OVERRIDES);
  });
  afterAll(async () => {
    await t.close();
  });

  it("marks the user verified without a name, then allows applying", async () => {
    const did = "did:privy:demo-user";
    const verified = await t.call(did, "POST", "/identity/demo", {});
    expect(verified.status).toBe(201);
    expect(await (await t.call(did, "GET", "/identity")).json()).toEqual({
      status: "verified",
    });
    expect((await t.call(did, "POST", "/direct-loans", request)).status).toBe(
      201,
    );
  });

  it("is absent when demo tools are off", async () => {
    const off = await testApp({
      ...DIRECT_OVERRIDES,
      demoTools: false,
      demoIncome: false,
    });
    try {
      const response = await off.call(
        "did:privy:demo-off",
        "POST",
        "/identity/demo",
        {},
      );
      expect(response.status).toBe(404);
    } finally {
      await off.close();
    }
  });
});
