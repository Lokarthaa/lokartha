import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BODY_LIMIT_MARKER, limitBody } from "./http";
import { Router } from "./router";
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
    const app = new Router()
      .post("/open", (c) => c.json({}))
      .delete("/closed", limitBody(), (c) => c.json({}))
      .get("/read", (c) => c.json({}));
    expect(writeRoutes(app.routes).unlimited).toEqual(["POST /open"]);
  });
});

describe("Next.js route handlers", () => {
  const apiDir = fileURLToPath(
    new URL("../../../apps/web/src/app/api", import.meta.url),
  );

  it("serves every API endpoint from apps/web/src/app/api", () => {
    const missing: string[] = [];
    for (const { method, path } of t.app.endpoints()) {
      const segments = path
        .split("/")
        .filter(Boolean)
        .map((s) => (s.startsWith(":") ? `[${s.slice(1)}]` : s));
      const file = join(apiDir, ...segments, "route.ts");
      const source = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (!source.includes(`export const ${method} = handler;`)) {
        missing.push(`${method} ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
