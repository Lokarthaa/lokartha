import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_ERROR_CODES } from "@lokartha/shared";
import { describe, expect, it } from "vitest";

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

const CODE_LITERAL = /^"([A-Z][A-Z_]+)"$/;
const CODE_LITERALS = /"([A-Z][A-Z_]+)"/g;
const OPENING = "([{";
const CLOSING = ")]}";

/** The index of the quote that closes the string opened at `open`. */
function endOfString(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[open]) return i;
  }
  return text.length;
}

/**
 * Read one expression starting at `start`: it ends at the first comma or
 * closing bracket that is not nested in brackets or a string. Returns the
 * trimmed text and the index it stopped at.
 */
function readExpression(
  text: string,
  start: number,
): { expression: string; end: number } {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '"' || char === "'" || char === "`") {
      i = endOfString(text, i);
    } else if (OPENING.includes(char)) {
      depth++;
    } else if (depth > 0 && CLOSING.includes(char)) {
      depth--;
    } else if (
      depth === 0 &&
      (char === "," || char === ";" || CLOSING.includes(char))
    ) {
      return { expression: text.slice(start, i).trim(), end: i };
    }
  }
  return { expression: text.slice(start).trim(), end: text.length };
}

/** The arguments of the call whose `(` is at `open`. */
function callArguments(text: string, open: number): string[] {
  const args: string[] = [];
  let position = open + 1;
  while (position < text.length && text.charAt(position - 1) !== ")") {
    const { expression, end } = readExpression(text, position);
    if (expression !== "") args.push(expression);
    if (text.charAt(end) !== ",") break;
    position = end + 1;
  }
  return args;
}

/** What a scan of source text found. */
interface Scan {
  /** Every string literal used as an error code. */
  codes: Set<string>;
  /** Error codes that are not a string literal, as source text. */
  dynamic: string[];
}

/** `ApiError` and every class that extends it, anywhere in `texts`. */
function errorClasses(texts: readonly string[]): string[] {
  const names = new Set(["ApiError"]);
  for (const text of texts) {
    for (const match of text.matchAll(
      /class\s+(\w+)\s+extends\s+ApiError\b/g,
    )) {
      if (match[1]) names.add(match[1]);
    }
  }
  return [...names];
}

/** The text with `//` and `/* *\/` comments blanked, so prose is not scanned. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => " ".repeat(comment.length))
    .replace(/(^|\s)\/\/.*$/gm, (line) => " ".repeat(line.length));
}

/**
 * Find the error codes the text emits: every code literal in an `error:`
 * property or in the arguments of `new <ApiError class>(...)` or `super(status,
 * code)`, and every code that is not a literal (`error: value`,
 * `super(status, code)`, `new ApiError(status, value)`).
 */
function scanSource(source: string, classes: readonly string[]): Scan {
  const text = withoutComments(source);
  const codes = new Set<string>();
  const dynamic: string[] = [];

  for (const match of text.matchAll(/\berror:\s*/g)) {
    // A property of an object literal follows `{` or `,`; a parameter or a
    // type annotation (`(error: Error)`) follows `(` and is not a code.
    const before = text.slice(0, match.index).trimEnd().slice(-1);
    if (before !== "{" && before !== ",") continue;
    const { expression } = readExpression(text, match.index + match[0].length);
    if (CODE_LITERAL.test(expression)) codes.add(expression.slice(1, -1));
    else dynamic.push(`error: ${expression}`);
  }

  const calls = new RegExp(
    `\\b(new\\s+(${classes.join("|")})|super)\\s*\\(`,
    "g",
  );
  for (const match of text.matchAll(calls)) {
    const args = callArguments(text, match.index + match[0].length - 1);
    const isSuper = match[1] === "super";
    // `super(message)` is the plain Error base class, not an ApiError.
    if (isSuper && args.length < 2) continue;
    for (const arg of args) {
      for (const literal of arg.matchAll(CODE_LITERALS)) {
        if (literal[1]) codes.add(literal[1]);
      }
    }
    const code = args[1];
    if (
      (isSuper || match[2] === "ApiError") &&
      code !== undefined &&
      !CODE_LITERAL.test(code)
    ) {
      dynamic.push(`${match[1]}(${args.join(", ")})`);
    }
  }
  return { codes, dynamic };
}

function scanApi(): { codes: Map<string, string>; dynamic: string[] } {
  const files = sources();
  const classes = errorClasses(files.map(([, text]) => text));
  const codes = new Map<string, string>();
  const dynamic: string[] = [];
  for (const [file, text] of files) {
    const scan = scanSource(text, classes);
    for (const code of scan.codes) codes.set(code, file);
    for (const entry of scan.dynamic) dynamic.push(`${file}: ${entry}`);
  }
  return { codes, dynamic };
}

describe("scanSource", () => {
  const scan = (text: string): Scan => scanSource(text, ["ApiError", "Gone"]);

  it("finds a literal code whatever the status expression is", () => {
    expect(scan(`throw new ApiError(SOME_STATUS, "CODE_ONE");`).codes).toEqual(
      new Set(["CODE_ONE"]),
    );
    expect(scan(`throw new ApiError(409, "CODE_TWO");`).codes).toEqual(
      new Set(["CODE_TWO"]),
    );
  });

  it("finds a literal in super(status, code) of an error subclass", () => {
    const text = `class Gone extends ApiError { constructor() { super(410, "GONE_CODE"); } }`;
    expect(scan(text).codes).toEqual(new Set(["GONE_CODE"]));
    expect(errorClasses([text])).toEqual(["ApiError", "Gone"]);
  });

  it("finds literals in a subclass constructor call and in error: properties", () => {
    expect(scan(`throw new Gone("SUB_CODE");`).codes).toEqual(
      new Set(["SUB_CODE"]),
    );
    expect(scan(`return c.json({ error: "JSON_CODE" }, 429);`).codes).toEqual(
      new Set(["JSON_CODE"]),
    );
    expect(
      scan(`c.json({ ok: false, error: "LATE_CODE", n: 1 })`).codes,
    ).toEqual(new Set(["LATE_CODE"]));
  });

  it("reports a code that is not a literal", () => {
    expect(scan(`super(n, code);`).dynamic).toEqual(["super(n, code)"]);
    expect(scan(`c.json({ error: variable }, 400)`).dynamic).toEqual([
      "error: variable",
    ]);
    expect(scan(`throw new ApiError(422, result.reason);`).dynamic).toEqual([
      "new ApiError(422, result.reason)",
    ]);
    expect(scan(`c.json({ error: fn(a, "NOT_A_CODE") })`).dynamic).toEqual([
      'error: fn(a, "NOT_A_CODE")',
    ]);
  });

  it("ignores comments, parameters and type annotations", () => {
    const found = scan(`// { error: "IN_COMMENT" }
/** new ApiError(400, "IN_DOC") */
function f(error: Error, c: Context): void {}`);
    expect(found.codes.size).toBe(0);
    expect(found.dynamic).toEqual([]);
  });

  it("ignores the plain Error super call and other calls", () => {
    const found = scan(`super(code); logger.error("MESSAGE_ONLY", { a: 1 });`);
    expect(found.codes.size).toBe(0);
    expect(found.dynamic).toEqual([]);
  });
});

describe("API_ERROR_CODES", () => {
  const listed: readonly string[] = Object.keys(API_ERROR_CODES);

  it("lists every code the sources throw or answer with", () => {
    const { codes } = scanApi();
    expect(codes.size).toBeGreaterThan(15);
    const missing = [...codes].filter(([code]) => !listed.includes(code));
    expect(missing).toEqual([]);
  });

  it("holds no code that nothing emits, apart from the verifier reasons", () => {
    const { codes } = scanApi();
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
    // Codes listed ahead of the route that throws them; drop each as its route lands.
    const pending = new Set<string>();
    const unused = listed.filter(
      (code) => !codes.has(code) && !verifier.has(code) && !pending.has(code),
    );
    expect(unused).toEqual([]);
    // A code that is thrown now needs no exemption: drop it from `pending`.
    expect([...pending].filter((code) => codes.has(code))).toEqual([]);
  });

  it("has no duplicates", () => {
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("lists the status of every literal ApiError the sources throw", () => {
    const codes = API_ERROR_CODES as Readonly<
      Record<string, readonly number[]>
    >;
    const unlisted: string[] = [];
    for (const [file, text] of sources()) {
      for (const match of withoutComments(text).matchAll(
        /\b(?:new\s+ApiError|super)\(\s*(\d{3}),\s*"([A-Z][A-Z_]+)"/g,
      )) {
        const [, status, code] = match;
        if (!codes[code ?? ""]?.includes(Number(status))) {
          unlisted.push(`${file}: ${status} ${code}`);
        }
      }
    }
    expect(unlisted).toEqual([]);
  });

  it("allows a non-literal code only where it forwards a stored code or a verifier reason", () => {
    expect(scanApi().dynamic).toEqual([
      "http.ts: error: error.code",
      "services/proof-intake.ts: new ApiError(422, result.reason)",
    ]);
  });
});
