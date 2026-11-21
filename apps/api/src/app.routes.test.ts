import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BODY_LIMIT_MARKER, limitBody } from "./http";
import { type TestApp, testApp } from "./test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});

interface RouteEntry {
  method: string;
  path: string;
  handler: { name: string };
}

/** Routes that can carry a body (not GET, HEAD, OPTIONS or `use`), and those lacking a body limit. */
function writeRoutes(routes: readonly RouteEntry[]): {
  all: string[];
  unlimited: string[];
} {
  const all = new Set<string>();
  const limited = new Set<string>();
  for (const route of routes) {
    if (["ALL", "GET", "HEAD", "OPTIONS"].includes(route.method)) continue;
    const key = `${route.method} ${route.path}`;
    all.add(key);
    if (route.handler.name === BODY_LIMIT_MARKER) limited.add(key);
  }
  return {
    all: [...all],
    unlimited: [...all].filter((key) => !limited.has(key)),
  };
}

describe("route table", () => {
  it("puts a body limit on every route that takes a body", () => {
    const { all, unlimited } = writeRoutes(t.app.routes);
    expect(all).toEqual(
      expect.arrayContaining([
        "POST /koperasi",
        "DELETE /consents/:id",
        "POST /applications/:id/proofs",
        "POST /applications/:id/credit-review",
      ]),
    );
    expect(unlimited).toEqual([]);
  });

  it("reports a write route that has no limit", () => {
    const app = new Hono()
      .post("/open", (c) => c.json({}))
      .delete("/closed", limitBody(), (c) => c.json({}))
      .get("/read", (c) => c.json({}));
    expect(writeRoutes(app.routes).unlimited).toEqual(["POST /open"]);
  });
});
