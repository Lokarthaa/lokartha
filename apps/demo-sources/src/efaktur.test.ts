import { generatePersona, InvoiceEvidence } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { get, harness, login, loginRequest } from "./test-harness";

const { app, config } = harness();
const seller = generatePersona("warung_qris_lancar", 1).statement
  .accountHolderName;

describe("e-Faktur Tiruan", () => {
  it("serves one unpaid invoice for the demo seller", async () => {
    const invoice = (await (
      await get(app, "/efaktur/api/invoice?persona=warung_qris_lancar")
    ).json()) as {
      seller: { name: string };
      buyer: { name: string };
      number: string;
      issueDate: string;
      dueDate: string;
      amount: number;
      status: string;
    };
    expect(invoice.seller.name).toBe(seller);
    expect(invoice.buyer.name).toMatch(/PT /);
    expect(invoice.number).toMatch(/^\d{3}\./);
    expect(invoice.issueDate < invoice.dueDate).toBe(true);
    expect(
      invoice.dueDate >
        new Date(config.now?.() ?? 0).toISOString().slice(0, 10),
    ).toBe(true);
    expect(invoice.amount).toBe(80_000_000);
    expect(invoice.status).toBe("BELUM_DIBAYAR");
  });

  it("shows mutations from the same buyer", async () => {
    const body = (await (await get(app, "/efaktur/api/mutations")).json()) as {
      accountHolderName: string;
      transactions: Array<{
        direction: string;
        amount: number;
        counterpartyName: string;
      }>;
    };
    expect(body.accountHolderName).toBe(seller);
    expect(body.transactions.length).toBeGreaterThan(0);
    for (const row of body.transactions) {
      expect(row.direction).toBe("in");
      expect(row.amount).toBeGreaterThan(0);
      expect(row.counterpartyName).toMatch(/PT /);
    }
  });

  it("asks the seller to sign in first", async () => {
    const res = await get(app, "/efaktur");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/efaktur/login");
    const html = await (await get(app, "/efaktur/login")).text();
    expect(html).toContain("TIRUAN");
    expect(html).toContain("e-Faktur Tiruan");
  });

  it("shows the signed-in seller's invoice without any script", async () => {
    const cookie = await login(app, "efaktur", "warung_qris_lancar");
    const html = await (await get(app, "/efaktur/", cookie)).text();
    expect(html).toContain(seller);
    expect(html).toContain("Rp80.000.000");
    expect(html).not.toContain("<script");
  });

  it("serves the signed-in seller's invoice as JSON for the Builder provider", async () => {
    expect((await get(app, "/efaktur/api/faktur")).status).toBe(401);
    const cookie = await login(app, "efaktur", "warung_qris_lancar");
    const res = await get(app, "/efaktur/api/faktur", cookie);
    expect(res.status).toBe(200);
    const invoice = InvoiceEvidence.parse(await res.json());
    expect(invoice.seller.name).toBe(seller);
    expect(invoice.status).toBe("BELUM_DIBAYAR");
  });

  it("refuses a wrong password", async () => {
    const res = await loginRequest(
      app,
      "efaktur",
      "warung_qris_lancar",
      "wrong",
    );
    expect(res.status).toBe(401);
  });

  it("does not take a bank session cookie", async () => {
    const cookie = await login(app, "bank", "warung_qris_lancar");
    expect((await get(app, "/efaktur/api/faktur", cookie)).status).toBe(401);
  });
});
