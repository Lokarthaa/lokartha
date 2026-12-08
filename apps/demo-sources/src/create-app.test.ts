import {
  BankStatement,
  generatePersona,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
  type SourceKind,
} from "@lokartha/shared";
import { generatePrivateKey } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";
import { createApp } from "./create-app";
import { payloadFor } from "./services";
import {
  get,
  harness,
  login,
  loginRequest,
  PASSWORD,
  SECRET,
  SEED,
} from "./test-harness";

const MONTHS = ["2026-07", "2026-08", "2026-09", "2026-10"] as const;
const LABEL = "TIRUAN — data sintetis";

function signatureLength(cookie: string): number {
  return (cookie.split(".")[1] as string).length;
}

describe("login pages", () => {
  it.each([
    ["bank", "Bank Tiruan"],
    ["qris", "Merchant QRIS Tiruan"],
    ["hr", "Portal HR Tiruan"],
    ["ideb", "iDeb Tiruan"],
  ])("serves the /%s login form labelled as synthetic", async (svc, name) => {
    const { app } = harness();
    const res = await get(app, `/${svc}/login`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain(LABEL);
    expect(html).toContain(`<title>${name}`);
    expect(html).toContain(`action="/${svc}/login"`);
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).not.toMatch(/https?:\/\//);
  });
});

describe("login", () => {
  it("redirects to the service home with a scoped session cookie", async () => {
    const { app } = harness();
    const res = await loginRequest(app, "bank", "warung_qris_lancar", PASSWORD);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/bank/");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/bank");
    expect(cookie).toContain("Max-Age=1800");
    expect(cookie).not.toContain("Secure");
  });

  it("marks the cookie Secure in production", async () => {
    const { app } = harness({ production: true });
    const res = await loginRequest(app, "bank", "warung_qris_lancar", PASSWORD);
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  it("rejects a wrong password", async () => {
    const { app } = harness();
    const res = await loginRequest(app, "bank", "warung_qris_lancar", "nope");
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain(LABEL);
  });

  it("rejects an unknown persona", async () => {
    const { app } = harness();
    const res = await loginRequest(app, "bank", "bukan_persona", PASSWORD);
    expect(res.status).toBe(401);
  });

  it("rejects a body that is not a form", async () => {
    const { app } = harness();
    const res = await app.request("/bank/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "warung_qris_lancar",
        password: PASSWORD,
      }),
    });
    expect(res.status).toBe(400);
  });

  it("answers 413 for a login body over 4096 bytes", async () => {
    const { app } = harness();
    const res = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      "x".repeat(5000),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "PAYLOAD_TOO_LARGE" });
  });

  it("limits failed attempts to 10 per minute per IP", async () => {
    const { app, advance } = harness();
    for (let i = 0; i < 10; i++) {
      const res = await loginRequest(
        app,
        "bank",
        "warung_qris_lancar",
        "x",
        "9.9.9.9",
      );
      expect(res.status).toBe(401);
    }
    const blocked = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      "x",
      "9.9.9.9",
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).not.toBeNull();

    // Even the right password is refused while blocked, on any service.
    const right = await loginRequest(
      app,
      "qris",
      "warung_qris_lancar",
      PASSWORD,
      "9.9.9.9",
    );
    expect(right.status).toBe(429);

    // Another IP is unaffected.
    const other = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      PASSWORD,
      "8.8.8.8",
    );
    expect(other.status).toBe(302);

    // The window slides: a minute later the first IP may try again.
    advance(60_001);
    const later = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      PASSWORD,
      "9.9.9.9",
    );
    expect(later.status).toBe(302);
  });

  it("takes the client address from an injected resolver", async () => {
    const app = createApp(harness().config, { clientIp: () => "1.1.1.1" });
    for (let i = 0; i < 10; i++) {
      await loginRequest(app, "bank", "warung_qris_lancar", "x", `10.0.0.${i}`);
    }
    const res = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      PASSWORD,
      "10.0.0.99",
    );
    expect(res.status).toBe(429);
  });

  it("uses the first x-forwarded-for entry by default", async () => {
    const { app } = harness();
    for (let i = 0; i < 10; i++) {
      await loginRequest(
        app,
        "bank",
        "warung_qris_lancar",
        "x",
        "7.7.7.7, 10.0.0.1",
      );
    }
    const res = await loginRequest(
      app,
      "bank",
      "warung_qris_lancar",
      PASSWORD,
      "7.7.7.7, 10.9.9.9",
    );
    expect(res.status).toBe(429);
  });
});

describe("service home", () => {
  it("shows the logged-in persona and links to the JSON endpoints", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await get(app, "/bank/", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(LABEL);
    expect(html).toContain("warung_qris_lancar");
    expect(html).toContain('href="/bank/api/statement');
  });

  it("sends visitors without a session to the login form", async () => {
    const { app } = harness();
    const res = await get(app, "/bank/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/bank/login");
  });
});

describe("shared data link", () => {
  const linkOf = async (
    app: ReturnType<typeof harness>["app"],
    svc: string,
    cookie: string,
  ) => {
    const html = await (await get(app, `/${svc}/`, cookie)).text();
    const match = /class="share-link"[^>]*value="([^"]+)"/.exec(html);
    expect(match).not.toBeNull();
    return new URL((match?.[1] ?? "").replaceAll("&amp;", "&"));
  };

  it.each([
    ["bank", "/bank/api/statement"],
    ["qris", "/qris/api/settlements"],
  ])("serves %s data to a link without a session", async (svc, path) => {
    const { app } = harness();
    const cookie = await login(app, svc, "warung_qris_lancar");
    const link = await linkOf(app, svc, cookie);
    expect(link.pathname).toBe(path);
    const res = await get(app, `${link.pathname}${link.search}`);
    expect(res.status).toBe(200);
    const withCookie = await get(
      app,
      `${link.pathname}?${new URLSearchParams({ variant: link.searchParams.get("variant") ?? "", seed: link.searchParams.get("seed") ?? "" })}`,
      cookie,
    );
    expect(await res.json()).toEqual(await withCookie.json());
  });

  it("refuses a link after 15 minutes", async () => {
    const h = harness();
    const cookie = await login(h.app, "bank", "warung_qris_lancar");
    const link = await linkOf(h.app, "bank", cookie);
    h.advance(15 * 60 * 1000);
    const res = await get(h.app, `${link.pathname}${link.search}`);
    expect(res.status).toBe(401);
  });

  it("refuses a bank link on the QRIS service and a broken token", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const link = await linkOf(app, "bank", cookie);
    const token = link.searchParams.get("t") ?? "";
    expect((await get(app, `/qris/api/settlements?t=${token}`)).status).toBe(
      401,
    );
    expect((await get(app, `/bank/api/statement?t=${token}x`)).status).toBe(
      401,
    );
  });

  it("shows a link on the credit history too, and it opens the report", async () => {
    const { app } = harness();
    const cookie = await login(app, "ideb", "warung_qris_lancar");
    const html = await (await get(app, "/ideb/", cookie)).text();
    const link = /class="share-link"[^>]*value="([^"]+)"/.exec(html)?.[1];
    expect(link).toContain("/ideb/api/report?");
    const url = new URL((link ?? "").replaceAll("&amp;", "&"));
    const res = await get(app, `${url.pathname}${url.search}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("facilities");
  });

  it("shows no link where the account has no data", async () => {
    const { app } = harness();
    const cookie = await login(app, "hr", "warung_qris_lancar");
    const html = await (await get(app, "/hr/", cookie)).text();
    expect(html).not.toContain('class="share-link"');
    expect(html).toContain("Belum ada data untuk dibagikan");
  });
});

describe("bank statement", () => {
  it("returns the persona statement as JSON", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await get(app, "/bank/api/statement", cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(
      generatePersona("warung_qris_lancar", SEED).statement,
    );
  });

  it("requires a session", async () => {
    const { app } = harness();
    const res = await get(app, "/bank/api/statement");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "UNAUTHENTICATED" });
  });

  it("serves the persona of the session, with the configured seed", async () => {
    const { app } = harness({ personaSeed: 7 });
    const cookie = await login(app, "bank", "pekerja_informal_bergaji");
    const res = await get(app, "/bank/api/statement", cookie);
    expect(await res.json()).toEqual(
      generatePersona("pekerja_informal_bergaji", 7).statement,
    );
  });

  it("narrows to one month with the running balance carried in", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const full = generatePersona("warung_qris_lancar", SEED).statement;
    const res = await get(app, "/bank/api/statement?month=2026-10", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as typeof full;
    expect(body.periodStart).toBe("2026-10-01");
    expect(body.periodEnd).toBe("2026-10-31");
    const october = full.transactions.filter((t) =>
      t.date.startsWith("2026-10"),
    );
    expect(october.length).toBeGreaterThan(0);
    expect(body.transactions).toEqual(october);
    const before = full.transactions.filter((t) => t.date < "2026-10-01");
    expect(body.openingBalance).toBe(before[before.length - 1]?.balanceAfter);
    expect(body.accountFingerprint).toBe(full.accountFingerprint);
  });

  it("clamps the first month to the statement period and keeps its opening balance", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const full = generatePersona("warung_qris_lancar", SEED).statement;
    const res = await get(app, "/bank/api/statement?month=2026-07", cookie);
    const body = (await res.json()) as typeof full;
    expect(body.periodStart).toBe(full.periodStart);
    expect(body.periodEnd).toBe("2026-07-31");
    expect(body.openingBalance).toBe(full.openingBalance);
  });

  it.each(PERSONA_IDS.flatMap((id) => MONTHS.map((month) => [id, month])))(
    "serves a %s statement for %s that parses as a BankStatement",
    async (id, month) => {
      const { app } = harness();
      const cookie = await login(app, "bank", id as PersonaId);
      const res = await get(app, `/bank/api/statement?month=${month}`, cookie);
      expect(res.status).toBe(200);
      expect(BankStatement.safeParse(await res.json()).success).toBe(true);
    },
  );

  it("answers 200 with an empty list for a month inside the period without transactions", () => {
    const persona = generatePersona("warung_qris_lancar", SEED);
    const quiet: PersonaData = {
      ...persona,
      statement: {
        ...persona.statement,
        transactions: persona.statement.transactions.filter(
          (t) => !t.date.startsWith("2026-09"),
        ),
      },
    };
    const result = payloadFor("bank", quiet, "2026-09");
    expect(result.ok).toBe(true);
    const payload = (result as { payload: BankStatement }).payload;
    expect(payload.transactions).toEqual([]);
    expect(payload.periodStart).toBe("2026-09-01");
    expect(payload.periodEnd).toBe("2026-09-30");
    expect(BankStatement.safeParse(payload).success).toBe(true);
  });

  it.each(["2026-13", "2026-1", "abc", "2026-10-01", ""])(
    "rejects invalid month %j with 400",
    async (month) => {
      const { app } = harness();
      const cookie = await login(app, "bank", "warung_qris_lancar");
      const res = await get(app, `/bank/api/statement?month=${month}`, cookie);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "INVALID_MONTH" });
    },
  );

  it.each(["2026-06", "2026-11", "2027-01"])(
    "answers 404 NO_DATA for month %s outside the period",
    async (month) => {
      const { app } = harness();
      const cookie = await login(app, "bank", "warung_qris_lancar");
      const res = await get(app, `/bank/api/statement?month=${month}`, cookie);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "NO_DATA" });
    },
  );
});

describe("session scoping", () => {
  it("does not accept a /bank cookie on /qris", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await get(app, "/qris/api/settlements", cookie);
    expect(res.status).toBe(401);
  });

  it("rejects a tampered cookie", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const middle = cookie.length - Math.floor(signatureLength(cookie) / 2);
    const flipped = cookie[middle] === "A" ? "B" : "A";
    const res = await get(
      app,
      "/bank/api/statement",
      cookie.slice(0, middle) + flipped + cookie.slice(middle + 1),
    );
    expect(res.status).toBe(401);
  });

  it("rejects a cookie after the 30 minute lifetime", async () => {
    const { app, advance } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    advance(30 * 60 * 1000 - 1);
    expect((await get(app, "/bank/api/statement", cookie)).status).toBe(200);
    advance(1);
    expect((await get(app, "/bank/api/statement", cookie)).status).toBe(401);
  });
});

describe("qris settlements", () => {
  it("returns the persona settlements", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_qris_lancar");
    const res = await get(app, "/qris/api/settlements", cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      generatePersona("warung_qris_lancar", SEED).qris,
    );
  });

  it("narrows to one month", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_qris_lancar");
    const full = generatePersona("warung_qris_lancar", SEED).qris;
    const res = await get(app, "/qris/api/settlements?month=2026-10", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as NonNullable<typeof full>;
    expect(body.merchantName).toBe(full?.merchantName);
    expect(body.settlements).toEqual(
      full?.settlements.filter((s) => s.date.startsWith("2026-10")),
    );
    expect(body.settlements.length).toBeGreaterThan(0);
  });

  it("rejects an invalid month and answers NO_DATA for an empty one", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_qris_lancar");
    expect(
      (await get(app, "/qris/api/settlements?month=oct", cookie)).status,
    ).toBe(400);
    const empty = await get(app, "/qris/api/settlements?month=2026-01", cookie);
    expect(empty.status).toBe(404);
    expect(await empty.json()).toEqual({ error: "NO_DATA" });
  });

  it("lets a persona without QRIS log in but has no data", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_tanpa_qris");
    const res = await get(app, "/qris/api/settlements", cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NO_DATA" });
  });
});

describe("payroll slips", () => {
  it("returns slips for personas that have payroll and NO_DATA for the rest", async () => {
    const { app } = harness();
    for (const id of PERSONA_IDS) {
      const expected = generatePersona(id, SEED).payroll;
      const cookie = await login(app, "hr", id);
      const res = await get(app, "/hr/api/slips", cookie);
      if (expected) {
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(expected);
      } else {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "NO_DATA" });
      }
    }
    expect(
      generatePersona("pekerja_informal_bergaji", SEED).payroll,
    ).toBeDefined();
  });

  it("requires a session", async () => {
    const { app } = harness();
    expect((await get(app, "/hr/api/slips")).status).toBe(401);
  });
});

describe("iDeb report", () => {
  it("serves the report as JSON and as a file download", async () => {
    const { app } = harness();
    const cookie = await login(app, "ideb", "warung_pinjol_tersembunyi");
    const expected = generatePersona("warung_pinjol_tersembunyi", SEED).ideb;

    const api = await get(app, "/ideb/api/report", cookie);
    expect(api.status).toBe(200);
    expect(api.headers.get("content-disposition")).toBeNull();
    expect(await api.json()).toEqual(expected);

    const file = await get(app, "/ideb/report.json", cookie);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toContain("attachment");
    expect(file.headers.get("content-type")).toContain("application/json");
    expect(await file.json()).toEqual(expected);
  });

  it("requires a session for both endpoints", async () => {
    const { app } = harness();
    expect((await get(app, "/ideb/api/report")).status).toBe(401);
    expect((await get(app, "/ideb/report.json")).status).toBe(401);
  });
});

describe("response headers", () => {
  it("never caches and locks down the pages", async () => {
    const { app } = harness();
    const res = await get(app, "/bank/login");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
  });
});

describe("loadConfig", () => {
  const SIGNERS: Record<string, string> = {
    DEMO_SOURCES_BANK_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_QRIS_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_HR_SIGNER_KEY: generatePrivateKey(),
    DEMO_SOURCES_IDEB_SIGNER_KEY: generatePrivateKey(),
  };
  const VALID: Record<string, string> = {
    DEMO_SOURCES_LOGIN_PASSWORD: PASSWORD,
    DEMO_SOURCES_SESSION_SECRET: SECRET,
    ...SIGNERS,
  };

  it("names every missing variable", () => {
    let message = "";
    try {
      loadConfig({});
    } catch (error) {
      message = (error as Error).message;
    }
    for (const name of Object.keys(VALID)) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain("DEMO_SOURCES_PORT");
    expect(message).not.toContain("DEMO_SOURCES_HOST");
    expect(message).not.toContain("DEMO_SOURCES_PERSONA_SEED");
  });

  it("treats empty strings as missing", () => {
    expect(() =>
      loadConfig({ ...VALID, DEMO_SOURCES_HR_SIGNER_KEY: "" }),
    ).toThrow("DEMO_SOURCES_HR_SIGNER_KEY");
  });

  it("applies defaults and maps each signer key to its source kind", () => {
    const config = loadConfig({
      ...VALID,
      DEMO_SOURCES_PORT: "",
      DEMO_SOURCES_PERSONA_SEED: "",
    });
    expect(config.port).toBe(4100);
    expect(config.personaSeed).toBe(1);
    expect(config.production).toBe(false);
    expect(config.loginPassword).toBe(PASSWORD);
    const expected: Record<SourceKind, string | undefined> = {
      bank: SIGNERS.DEMO_SOURCES_BANK_SIGNER_KEY,
      qris: SIGNERS.DEMO_SOURCES_QRIS_SIGNER_KEY,
      payroll: SIGNERS.DEMO_SOURCES_HR_SIGNER_KEY,
      ideb: SIGNERS.DEMO_SOURCES_IDEB_SIGNER_KEY,
    };
    expect(config.signerKeys).toEqual(expected);
  });

  it("binds to localhost unless a host is configured", () => {
    expect(loadConfig(VALID).host).toBe("127.0.0.1");
    expect(loadConfig({ ...VALID, DEMO_SOURCES_HOST: "" }).host).toBe(
      "127.0.0.1",
    );
    expect(loadConfig({ ...VALID, DEMO_SOURCES_HOST: "0.0.0.0" }).host).toBe(
      "0.0.0.0",
    );
  });

  it("reads explicit port, seed and production mode", () => {
    const config = loadConfig({
      ...VALID,
      DEMO_SOURCES_PORT: "4200",
      DEMO_SOURCES_PERSONA_SEED: "42",
      NODE_ENV: "production",
    });
    expect(config.port).toBe(4200);
    expect(config.personaSeed).toBe(42);
    expect(config.production).toBe(true);
  });

  it("defaults the public base url to localhost on the port and reads an explicit one", () => {
    expect(
      loadConfig({ ...VALID, DEMO_SOURCES_PORT: "4200" }).publicBaseUrl,
    ).toBe("http://localhost:4200");
    expect(
      loadConfig({
        ...VALID,
        DEMO_SOURCES_PUBLIC_URL: "https://tiruan.example.test",
      }).publicBaseUrl,
    ).toBe("https://tiruan.example.test");
    expect(
      loadConfig({ ...VALID, DEMO_SOURCES_PUBLIC_URL: "" }).publicBaseUrl,
    ).toBe("http://localhost:4100");
  });

  it.each([
    "not a url",
    "ftp://tiruan.example.test",
    "javascript:alert(1)",
    "https://tiruan.example.test/app",
    "https://tiruan.example.test/?x=1",
    "https://tiruan.example.test?",
    "https://tiruan.example.test#frag",
    "https://user:pass@tiruan.example.test",
  ])("rejects public base url %j", (url) => {
    expect(() =>
      loadConfig({ ...VALID, DEMO_SOURCES_PUBLIC_URL: url }),
    ).toThrow("DEMO_SOURCES_PUBLIC_URL");
  });

  it("stores the origin of the public base url", () => {
    expect(
      loadConfig({
        ...VALID,
        DEMO_SOURCES_PUBLIC_URL: "https://Tiruan.example.test:8443/",
      }).publicBaseUrl,
    ).toBe("https://tiruan.example.test:8443");
  });

  it("rejects a session secret shorter than 32 characters", () => {
    expect(() =>
      loadConfig({ ...VALID, DEMO_SOURCES_SESSION_SECRET: "too-short" }),
    ).toThrow("DEMO_SOURCES_SESSION_SECRET");
  });

  it.each([
    "0x1234",
    "not-hex",
    `0x${"zz".repeat(32)}`,
    `0x${"00".repeat(32)}`,
  ])("rejects signer key %j that is not a valid 32-byte key", (key) => {
    expect(() =>
      loadConfig({ ...VALID, DEMO_SOURCES_BANK_SIGNER_KEY: key }),
    ).toThrow("DEMO_SOURCES_BANK_SIGNER_KEY");
  });

  it("rejects signer keys that are not distinct", () => {
    expect(() =>
      loadConfig({
        ...VALID,
        DEMO_SOURCES_QRIS_SIGNER_KEY: (
          SIGNERS.DEMO_SOURCES_BANK_SIGNER_KEY as string
        )
          .toUpperCase()
          .replace("0X", "0x"),
      }),
    ).toThrow(/distinct/);
  });

  it.each(["-1", "1.5", "abc"])("rejects persona seed %j", (seed) => {
    expect(() =>
      loadConfig({ ...VALID, DEMO_SOURCES_PERSONA_SEED: seed }),
    ).toThrow("DEMO_SOURCES_PERSONA_SEED");
  });

  it.each(["0", "70000", "x"])("rejects port %j", (port) => {
    expect(() => loadConfig({ ...VALID, DEMO_SOURCES_PORT: port })).toThrow(
      "DEMO_SOURCES_PORT",
    );
  });
});
