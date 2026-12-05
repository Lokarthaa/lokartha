import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type TestApp, testApp, testConfig } from "../test/app";

/** A fresh secret per run. */
const SECRET = randomBytes(16).toString("hex");
let runs = 0;
let t: TestApp;
beforeAll(async () => {
  t = await testApp(
    {
      integrations: { ...testConfig.integrations, cronSecret: SECRET },
    },
    undefined,
    undefined,
    {
      relay: async () => {
        runs += 1;
      },
    },
  );
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  runs = 0;
});

const cron = (token: string | null, method = "POST") =>
  t.app.fetch(
    new Request("http://lokartha.test/cron/relayer", {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
  );

describe("the scheduled relayer run", () => {
  it("runs one relayer pass for the scheduler, by GET or POST", async () => {
    expect((await cron(SECRET)).status).toBe(200);
    expect((await cron(SECRET, "GET")).status).toBe(200);
    expect(runs).toBe(2);
  });

  it("is invisible to anyone without the secret", async () => {
    expect((await cron(null)).status).toBe(404);
    expect((await cron(randomBytes(16).toString("hex"))).status).toBe(404);
    expect(runs).toBe(0);
  });
});
