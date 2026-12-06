import { generatePrivateKey } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerlessApp } from "./vercel";

function env(): Record<string, string> {
  return {
    DEMO_SOURCES_LOGIN_PASSWORD: "demo-password-for-tests",
    DEMO_SOURCES_SESSION_SECRET: "test-session-secret-with-at-least-32-chars",
    DEMO_SOURCES_BANK_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_QRIS_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_HR_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_IDEB_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_PUBLIC_URL: "https://sources.example.test",
  };
}

async function login(
  app: { request: (r: Request) => Response | Promise<Response> },
  password: string,
) {
  return app.request(
    new Request("https://sources.example.test/bank/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        username: "warung_qris_lancar",
        password,
      }),
    }),
  );
}

describe("vercel entry", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("exports a fetch handler built from process.env", async () => {
    for (const [name, value] of Object.entries(env())) {
      vi.stubEnv(name, value);
    }
    const { default: app } = await import("./serverless");
    expect(typeof app.fetch).toBe("function");
    const response = await app.fetch(
      new Request("https://sources.example.test/bank/login"),
    );
    expect(response.status).toBe(200);
  });

  it("sets Secure session cookies even when NODE_ENV is not production", async () => {
    const app = createServerlessApp({ ...env(), NODE_ENV: "development" });
    const response = await login(app, "demo-password-for-tests");
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("Secure");
  });

  it("points dev proof urls at the public url", async () => {
    const app = createServerlessApp(env());
    const cookie = (await login(app, "demo-password-for-tests")).headers
      .get("set-cookie")
      ?.split(";")[0];
    const response = await app.request(
      new Request("https://sources.example.test/bank/api/dev-proof", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookie ?? "" },
        body: JSON.stringify({
          applicationRef: "application-ref-1",
          applicantRef: "applicant-ref-1",
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain(
      "https://sources.example.test/bank",
    );
  });

  it("serves a statement that ends within the last two weeks", async () => {
    const app = createServerlessApp({
      ...env(),
      DEMO_SOURCES_ANY_LOGIN: "true",
    });
    const cookie = (await login(app, "anything")).headers
      .get("set-cookie")
      ?.split(";")[0];
    const response = await app.request(
      new Request("https://sources.example.test/bank/api/statement", {
        headers: { cookie: cookie ?? "" },
      }),
    );
    expect(response.status).toBe(200);
    const { periodStart, periodEnd } = (await response.json()) as {
      periodStart: string;
      periodEnd: string;
    };
    const ageDays = (Date.now() - Date.parse(periodEnd)) / 86_400_000;
    expect(ageDays).toBeLessThan(14);
    const days = (Date.parse(periodEnd) - Date.parse(periodStart)) / 86_400_000;
    // Six months of history: a shorter statement is refused as incomplete.
    expect(days + 1).toBeGreaterThanOrEqual(182);
  });

  it("fails loudly without the public url", () => {
    const { DEMO_SOURCES_PUBLIC_URL: _omitted, ...rest } = env();
    expect(() => createServerlessApp(rest)).toThrow(/DEMO_SOURCES_PUBLIC_URL/);
  });

  it("fails loudly on missing secrets instead of using defaults", () => {
    expect(() =>
      createServerlessApp({
        DEMO_SOURCES_PUBLIC_URL: "https://sources.example.test",
      }),
    ).toThrow(/Missing required environment variables/);
  });
});
