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

/** Every module specifier in a source text: from, side-effect import, import(), require(), export ... from. */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
/** A path segment that is exactly `credit`, so `../credit-score` is fine. */
const CREDIT_SEGMENT = /(?:^|\/)credit(?:\/|$)/;
/** Barrels that re-export credit/ (or the whole package) and so would hide the import. */
const BARRELS: ReadonlySet<string> = new Set([
  "..",
  "../index",
  "./index",
  "@lokartha/shared",
]);

/** Test data and evaluation code: scoring and extraction must never depend on them. */
const FIXTURE_SEGMENT = /(?:^|\/)(?:personas|eval)(?:\/|$)/;

/** Dev proofs carry iDeb data, so scoring and extraction must never import them. */
const PROOFS_SEGMENT = /(?:^|\/)proofs(?:\/|$)/;

function forbiddenSpecifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)]
    .map((m) => m[1] ?? "")
    .filter(
      (spec) =>
        CREDIT_SEGMENT.test(spec) ||
        FIXTURE_SEGMENT.test(spec) ||
        PROOFS_SEGMENT.test(spec) ||
        BARRELS.has(spec),
    );
}

describe("forbiddenSpecifiers", () => {
  it.each([
    'import { a } from "../credit/ideb";',
    "import type { A } from '../../credit/ideb';",
    'import { a } from "../credit";',
    'import "../credit/ideb";',
    'const m = await import("../credit/ideb");',
    'const m = require("../credit");',
    'export { a } from "../credit/ideb";',
    'export * from "../credit";',
    'import {\n  a,\n  b,\n} from\n  "../credit/ideb";',
    'import { a } from "..";',
    'import { a } from "../index";',
    'import { a } from "./index";',
    'import { a } from "@lokartha/shared";',
    'import { a } from "../personas";',
    'import { a } from "../personas/generate";',
    'import { a } from "../eval";',
    'import { a } from "../eval/evaluate";',
    'export * from "../personas";',
    'import { a } from "../proofs";',
    'import { signDevProof } from "../proofs/claim";',
  ])("flags %j", (text) => {
    expect(forbiddenSpecifiers(text)).not.toHaveLength(0);
  });

  it.each([
    'import { a } from "../credit-score";',
    'import { a } from "../creditor/x";',
    'import { a } from "../money";',
    'import { a } from "../features";',
    'import { a } from "./score";',
    'import { a } from "../personas-list";',
    'import { a } from "../proofs-list";',
    'import { a } from "../evaluate";',
    'import { a } from "zod";',
    'const credit = "../credit";',
    "// the credit/ folder is off limits",
  ])("ignores %j", (text) => {
    expect(forbiddenSpecifiers(text)).toHaveLength(0);
  });
});

describe("credit-data separation (POJK 29/2024)", () => {
  const files = ["features", "ics"].flatMap((d) => sourceFiles(join(SRC, d)));

  it("scans the features and ics sources", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith("ics/score.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("features/rule-based.ts"))).toBe(true);
  });

  it.each(files)("%s imports neither credit/ nor a barrel", (file) => {
    expect(forbiddenSpecifiers(readFileSync(file, "utf8"))).toStrictEqual([]);
  });
});
