import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("services/ics.ts", () => {
  const source = readFileSync(new URL("./ics.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);

  it("reaches the database only through the ics store", () => {
    expect(imports).toContain("../db/ics-store");
    for (const forbidden of [
      "../db/client",
      "../db/schema",
      "../db/with-ics-role",
    ]) {
      expect(imports).not.toContain(forbidden);
    }
    expect(imports.filter((i) => i?.startsWith("drizzle-orm"))).toEqual([]);
  });
});
