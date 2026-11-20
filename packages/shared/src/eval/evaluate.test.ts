import { describe, expect, it } from "vitest";
import { RuleBasedExtractor } from "../features";
import { buildEvalDataset } from "./dataset";
import { evaluateExtractor } from "./evaluate";

describe("extractor evaluation set", () => {
  const cases = buildEvalDataset();
  const result = evaluateExtractor(new RuleBasedExtractor(), cases);

  it("holds at least 30 cases with one label per transaction", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const c of cases) {
      expect(c.labels).toHaveLength(c.input.statement.transactions.length);
    }
  });

  it("has unique case names and the hard variants", () => {
    const names = cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(
      names.filter((n) => n.startsWith("hard/")).length,
    ).toBeGreaterThanOrEqual(6);
  });

  it("reaches category accuracy of at least 90%", () => {
    expect(result.categoryAccuracy).toBeGreaterThanOrEqual(0.9);
  });

  it("finds every loan transaction", () => {
    expect(result.pinjamanRecall).toBe(1);
  });

  it("raises exactly the expected anomalies in every case", () => {
    const failed = Object.entries(result.anomalyHits)
      .filter(([, hit]) => !hit.ok)
      .map(([name, hit]) => ({ name, ...hit }));
    expect(failed).toEqual([]);
    expect(Object.keys(result.anomalyHits)).toHaveLength(cases.length);
  });
});
