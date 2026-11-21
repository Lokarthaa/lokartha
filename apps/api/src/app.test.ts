import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { fixedClock } from "./clock";
import type { ApiConfig } from "./config";

const key = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const address = "0x1111111111111111111111111111111111111111";

const config: ApiConfig = {
  port: 4000,
  host: "127.0.0.1",
  databaseUrl: "postgres://localhost/test",
  privyAppId: "app-id",
  privyVerificationKey: "key",
  adminPrivyDids: [],
  nullifierKey: key(1),
  fingerprintKey: key(2),
  columnKey: key(3),
  devWitnesses: {
    bank: address,
    qris: address,
    payroll: address,
    ideb: address,
  },
  corsOrigins: [],
};

describe("GET /health", () => {
  it("returns ok with security headers", async () => {
    const app = createApp({ config, clock: fixedClock(0) });
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const app = createApp({ config, clock: fixedClock(0) });
    const response = await app.request("/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "NOT_FOUND" });
  });
});
