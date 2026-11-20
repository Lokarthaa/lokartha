/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
      ? [path]
      : [];
  });
}

describe("credit-data separation (POJK 29/2024)", () => {
  const files = ["features", "ics"].flatMap((d) => sourceFiles(join(SRC, d)));

  it("scans the features and ics sources", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith("ics/score.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("features/rule-based.ts"))).toBe(true);
  });

  it.each(files)("%s does not import credit/", (file) => {
    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(/from\s+["'][^"']*\/credit(\/|["'])/);
    expect(text).not.toMatch(/from\s+["']\.\.\/credit/);
    expect(text).not.toContain("/credit/");
  });
});
