import { describe, expect, it } from "vitest";
import { SERVICES } from "./services";
import { harness } from "./test-harness";

describe("index page", () => {
  it("lists every mock site on the root path", async () => {
    const { app } = harness();
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    for (const service of SERVICES) {
      expect(html).toContain(`href="/${service.prefix}/login"`);
      expect(html).toContain(service.name);
    }
    expect(html).toContain('href="/efaktur"');
  });

  it("marks the page as synthetic test data", async () => {
    const { app } = harness();
    const html = await (await app.request("/")).text();
    expect(html).toContain("TIRUAN");
  });

  it("keeps the security headers on the index", async () => {
    const { app } = harness();
    const res = await app.request("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toBeTruthy();
  });

  it("still answers 404 for unknown paths", async () => {
    const { app } = harness();
    expect((await app.request("/nope")).status).toBe(404);
  });
});
