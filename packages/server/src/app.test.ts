import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "./test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});

describe("GET /health", () => {
  it("returns ok with security headers, without a token", async () => {
    const response = await t.app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns a JSON 404 for unknown routes once signed in", async () => {
    const response = await t.call("did:privy:someone", "GET", "/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "NOT_FOUND" });
  });
});
