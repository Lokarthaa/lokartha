import { describe, expect, it } from "vitest";
import { get, harness, login, loginRequest } from "./test-harness";

describe("bank demo page", () => {
  it("accepts any username and password when the demo flag is on", async () => {
    const { app } = harness({ anyLogin: true });
    const res = await loginRequest(app, "bank", "siapa-saja", "apa-saja");
    expect(res.status).toBe(302);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect((await get(app, "/bank", cookie)).status).toBe(200);
  });

  it("switches sample data and shows a refresh link", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const html = await (
      await get(app, "/bank?variant=warung_tanpa_qris&seed=9", cookie)
    ).text();
    expect(html).toContain("Wati Fiktif");
    expect(html).toContain('data-persona="warung_tanpa_qris"');
    expect(html).toContain("Ganti data");
    expect(html).toContain("seed=10");
  });
});
