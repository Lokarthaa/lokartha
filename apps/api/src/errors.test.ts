import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_ERROR_CODES } from "./errors";

const SRC = fileURLToPath(new URL(".", import.meta.url));

/** Every non-test source file of the API, as [relative path, text]. */
function sources(dir: string = SRC): [string, string][] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) {
      return entry.name === "test" ? [] : sources(`${path}/`);
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
      return [];
    }
    return [[path.slice(SRC.length), readFileSync(path, "utf8")]];
  });
}

/** A literal code in `new ApiError(status, "CODE")`, `super(status, "CODE")` or `{ error: "CODE" }`. */
const LITERAL_CODE =
  /(?:new ApiError|super)\(\s*\d{3},\s*"([A-Z][A-Z_]*)"|\{\s*error:\s*"([A-Z][A-Z_]*)"/g;
/** Any ApiError built with something other than a literal code. */
const DYNAMIC_ERROR = /new ApiError\(\s*\d{3},\s*([^"\s][^)]*)\)/g;

function thrownCodes(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [file, text] of sources()) {
    for (const match of text.matchAll(LITERAL_CODE)) {
      const code = match[1] ?? match[2];
      if (code) found.set(code, file);
    }
  }
  return found;
}

describe("API_ERROR_CODES", () => {
  const listed: readonly string[] = API_ERROR_CODES;

  it("lists every code the sources throw or answer with", () => {
    const found = thrownCodes();
    expect(found.size).toBeGreaterThan(15);
    const missing = [...found].filter(([code]) => !listed.includes(code));
    expect(missing).toEqual([]);
  });

  it("holds no code that nothing emits, apart from the verifier reasons", () => {
    const found = thrownCodes();
    const verifier = new Set([
      "MALFORMED",
      "UNKNOWN_PROVIDER",
      "IDENTIFIER_MISMATCH",
      "BAD_SIGNATURE",
      "UNTRUSTED_WITNESS",
      "WRONG_APPLICANT",
      "STALE",
      "FUTURE_TIMESTAMP",
      "MALFORMED_DATA",
      "INCOMPLETE",
    ]);
    const unused = listed.filter(
      (code) => !found.has(code) && !verifier.has(code),
    );
    expect(unused).toEqual([]);
  });

  it("has no duplicates", () => {
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("allows a non-literal code only for a verifier reason", () => {
    const dynamic = sources().flatMap(([file, text]) =>
      [...text.matchAll(DYNAMIC_ERROR)].map(
        (match) => `${file}: ${match[1]?.trim()}`,
      ),
    );
    expect(dynamic).toEqual(["services/proof-intake.ts: result.reason"]);
  });
});
