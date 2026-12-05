import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const DID = "did:privy:satu-peran";

describe("one account, one role", () => {
  it("starts with no role and keeps the first one chosen", async () => {
    const before = await t.call(DID, "GET", "/me");
    expect((await before.json()).role).toBeNull();

    const chosen = await t.call(DID, "POST", "/me/role", { role: "lender" });
    expect(chosen.status).toBe(200);
    expect(await chosen.json()).toEqual({ role: "lender" });

    const again = await t.call(DID, "POST", "/me/role", { role: "lender" });
    expect(await again.json()).toEqual({ role: "lender" });

    const other = await t.call(DID, "POST", "/me/role", { role: "borrower" });
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "ROLE_TAKEN" });

    const after = await t.call(DID, "GET", "/me");
    expect((await after.json()).role).toBe("lender");
  });

  it("refuses a role that is not borrower or lender", async () => {
    const response = await t.call(DID, "POST", "/me/role", { role: "admin" });
    expect(response.status).toBe(400);
  });

  it("does not let a lender account ask for a loan", async () => {
    await t.call(DID, "POST", "/me/role", { role: "lender" });
    const response = await t.call(DID, "POST", "/direct-loans", {
      businessName: "Warung Satu",
      purpose: "Stok dagangan",
      product: "invoice",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "WRONG_ROLE" });
  });
});
