import { describe, expect, it } from "vitest";
import { lin } from "./linear";

describe("lin", () => {
  it("maps the end points and clips outside them", () => {
    expect(lin(0.8, 0.8, 0, 0.2, 100)).toBe(0);
    expect(lin(0.2, 0.8, 0, 0.2, 100)).toBe(100);
    expect(lin(1.5, 0.8, 0, 0.2, 100)).toBe(0);
    expect(lin(0, 0.8, 0, 0.2, 100)).toBe(100);
  });

  it("interpolates the midpoint", () => {
    expect(lin(0.5, 0.8, 0, 0.2, 100)).toBeCloseTo(50, 10);
    expect(lin(4, 2, 0, 6, 100)).toBe(50);
  });

  it("clips an ascending scale at both ends", () => {
    expect(lin(-10, -3, 0, 2, 100)).toBe(0);
    expect(lin(10, -3, 0, 2, 100)).toBe(100);
  });

  it("rejects NaN and a degenerate scale", () => {
    expect(() => lin(Number.NaN, 0, 0, 1, 100)).toThrow(RangeError);
    expect(() => lin(1, 1, 0, 1, 100)).toThrow(RangeError);
  });

  it("handles infinite input without NaN", () => {
    expect(lin(Number.POSITIVE_INFINITY, 0.8, 0, 0.2, 100)).toBe(0);
    expect(lin(Number.NEGATIVE_INFINITY, 0.8, 0, 0.2, 100)).toBe(100);
  });
});
