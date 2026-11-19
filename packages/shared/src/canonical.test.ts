import { describe, expect, it } from "vitest";
import { canonicalJson, hashCanonical } from "./canonical";
import { fromUnits, toUnits, UNITS_PER_RUPIAH } from "./money";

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
});
