import { describe, expect, it } from "vitest";
import { mulberry32 } from "./prng";

function draw(rng: () => number, n: number): number[] {
  return Array.from({ length: n }, () => rng());
}

describe("mulberry32", () => {
  it("yields the same sequence for the same seed", () => {
    expect(draw(mulberry32(1), 20)).toEqual(draw(mulberry32(1), 20));
  });

  it("yields different sequences for different seeds", () => {
    expect(draw(mulberry32(1), 5)).not.toEqual(draw(mulberry32(2), 5));
  });

  it("stays inside [0, 1)", () => {
    for (const v of draw(mulberry32(7), 1000)) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it("is roughly uniform", () => {
    const values = draw(mulberry32(3), 5000);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(mean).toBeGreaterThan(0.47);
    expect(mean).toBeLessThan(0.53);
  });

  it("pins the first value for seed 1", () => {
    expect(mulberry32(1)()).toBeCloseTo(0.6270739405881613, 12);
  });
});
