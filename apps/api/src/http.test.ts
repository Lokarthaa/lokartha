import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Clock } from "./clock";
import { rateLimit } from "./http";

function limitedApp(clock: Clock): Hono {
  return new Hono().get(
    "/",
    rateLimit({
      key: (c) => c.req.header("x-user") ?? "",
      max: 2,
      windowMs: 1000,
      clock,
    }),
    (c) => c.text("ok"),
  );
}

const hit = (app: Hono, user: string): Response | Promise<Response> =>
  app.request("/", { headers: { "x-user": user } });

describe("rateLimit", () => {
  it("rejects past max, counts keys apart, and resets after the window", async () => {
    let now = 0;
    const app = limitedApp({ nowMs: () => now });
    expect((await hit(app, "a")).status).toBe(200);
    expect((await hit(app, "a")).status).toBe(200);
    const limited = await hit(app, "a");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "RATE_LIMITED" });
    expect((await hit(app, "b")).status).toBe(200);
    now = 999;
    expect((await hit(app, "a")).status).toBe(429);
    now = 1000;
    expect((await hit(app, "a")).status).toBe(200);
  });

  it("keeps counters per limiter, not module-wide", async () => {
    const clock = { nowMs: () => 0 };
    const first = limitedApp(clock);
    const second = limitedApp(clock);
    await hit(first, "a");
    await hit(first, "a");
    expect((await hit(first, "a")).status).toBe(429);
    expect((await hit(second, "a")).status).toBe(200);
  });
});
