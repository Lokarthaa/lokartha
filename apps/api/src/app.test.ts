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

describe("CORS", () => {
  const ALLOWED = "https://app.example.test";
  const OTHER = "https://evil.example.test";
  let cors: TestApp;
  beforeAll(async () => {
    cors = await testApp({ corsOrigins: [ALLOWED] });
  });
  afterAll(async () => {
    await cors.close();
  });

  const withOrigin = (origin: string) => ({ headers: { Origin: origin } });

  it("allows a listed origin without credentials", async () => {
    const response = await cors.app.request("/health", withOrigin(ALLOWED));
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  it("sends no allow-origin header to another origin", async () => {
    const response = await cors.app.request("/health", withOrigin(OTHER));
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("answers the preflight of a listed origin with 204 and no token", async () => {
    const response = await cors.app.request("/applications", {
      method: "OPTIONS",
      headers: {
        Origin: ALLOWED,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET,POST,PATCH,DELETE",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
      "Authorization,Content-Type",
    );
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  it("lists PATCH in the preflight of a listed origin", async () => {
    const response = await cors.app.request("/applications", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED, "Access-Control-Request-Method": "PATCH" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
      "PATCH",
    );
  });

  it("gives the preflight of another origin no allow-origin header", async () => {
    const response = await cors.app.request("/applications", {
      method: "OPTIONS",
      headers: { Origin: OTHER, "Access-Control-Request-Method": "POST" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("adds no CORS headers at all when no origin is configured", async () => {
    const response = await t.app.request("/health", withOrigin(ALLOWED));
    expect(
      [...response.headers.keys()].filter((k) => /^access-control/i.test(k)),
    ).toEqual([]);
    const preflight = await t.app.request("/applications", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED, "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBeNull();
  });
});
