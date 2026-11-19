import { describe, expect, it } from "vitest";
import { canonicalJson, hashCanonical } from "./canonical";
import { fromUnits, isoDate, toUnits, UNITS_PER_RUPIAH } from "./money";

describe("canonicalJson", () => {
  it("sorts keys recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      '{"a":{"c":3,"d":2},"b":1}',
    );
  });

  it("sorts keys inside arrays of objects and keeps array order", () => {
    expect(canonicalJson([{ b: 1, a: 2 }, 3])).toBe('[{"a":2,"b":1},3]');
  });

  it("serializes bigint as string", () => {
    expect(canonicalJson({ v: 10n })).toBe('{"v":"10"}');
  });
});

describe("canonicalJson edge cases", () => {
  it("handles null and nested bigint", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson({ a: [{ v: 1n }], n: null })).toBe(
      '{"a":[{"v":"1"}],"n":null}',
    );
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["top-level undefined", undefined],
    ["undefined property", { a: undefined }],
    ["undefined array item", [undefined]],
    ["function", () => 1],
    ["symbol", Symbol("x")],
    ["Map", new Map()],
    ["Set", new Set()],
    ["Date", new Date(0)],
    ["class instance", new (class Foo {})()],
  ])("throws TypeError on %s", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  it("preserves a __proto__ key", () => {
    const parsed = JSON.parse('{"b":1,"__proto__":{"x":1}}');
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"x":1},"b":1}');
  });

  it("accepts null-prototype objects", () => {
    const o = Object.create(null);
    o.b = 1;
    o.a = 2;
    expect(canonicalJson(o)).toBe('{"a":2,"b":1}');
  });
});

describe("hashCanonical", () => {
  it("is deterministic regardless of key order", () => {
    const a = hashCanonical({ x: 1, y: { p: 1, q: 2 } });
    const b = hashCanonical({ y: { q: 2, p: 1 }, x: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("changes when a value changes", () => {
    expect(hashCanonical({ x: 1 })).not.toBe(hashCanonical({ x: 2 }));
  });
});

describe("money", () => {
  it("converts rupiah to units", () => {
    expect(UNITS_PER_RUPIAH).toBe(100n);
    expect(toUnits(5_000_000)).toBe(500_000_000n);
  });

  it("round-trips units to rupiah", () => {
    expect(fromUnits(toUnits(123_456))).toBe(123_456);
  });

  it("toUnits rejects fractional and unsafe rupiah", () => {
    expect(() => toUnits(1.5)).toThrow(RangeError);
    expect(() => toUnits(2 ** 53)).toThrow(RangeError);
  });

  it("fromUnits rejects values above MAX_SAFE_INTEGER", () => {
    expect(() =>
      fromUnits((BigInt(Number.MAX_SAFE_INTEGER) + 1n) * UNITS_PER_RUPIAH),
    ).toThrow(RangeError);
  });

  it("fromUnits rejects non-multiples of 100 instead of truncating", () => {
    expect(() => fromUnits(150n)).toThrow(RangeError);
    expect(() => fromUnits(1n)).toThrow(RangeError);
    expect(fromUnits(0n)).toBe(0);
  });
});

describe("isoDate", () => {
  it.each(["2026-02-31", "2026-13-45", "0000-00-00", "2025-02-29"])(
    "rejects %s",
    (d) => {
      expect(isoDate.safeParse(d).success).toBe(false);
    },
  );

  it.each(["2024-02-29", "2026-12-31", "0001-01-01"])("accepts %s", (d) => {
    expect(isoDate.safeParse(d).success).toBe(true);
  });
});
