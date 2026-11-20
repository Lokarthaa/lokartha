import type { AnomalyCode, FeatureExtractor } from "../features";
import type { EvalCase } from "./dataset";

export interface EvalResult {
  /** Share of categorized in-window transactions whose category equals the label. */
  categoryAccuracy: number;
  /** Share of labelled pinjaman transactions the extractor also called pinjaman. */
  pinjamanRecall: number;
  /** Per case: anomaly codes expected versus found (as sets). */
  anomalyHits: Record<
    string,
    { expected: AnomalyCode[]; found: AnomalyCode[]; ok: boolean }
  >;
}

function sortedUnique(codes: readonly AnomalyCode[]): AnomalyCode[] {
  return [...new Set(codes)].sort();
}

/**
 * Runs the extractor over every case. Transactions outside the 91-day window
 * are never categorized, so they are left out of the category metrics.
 */
export function evaluateExtractor(
  extractor: FeatureExtractor,
  cases: readonly EvalCase[],
): EvalResult {
  let total = 0;
  let correct = 0;
  let loans = 0;
  let loansFound = 0;
  const anomalyHits: EvalResult["anomalyHits"] = {};

  for (const c of cases) {
    const out = extractor.extract(c.input);
    for (const tx of [
      ...out.inferred.transactions,
      ...out.creditObservations,
    ]) {
      const truth = c.labels[tx.index];
      if (truth === undefined) continue;
      total += 1;
      if (tx.category === truth) correct += 1;
      if (truth === "pinjaman") {
        loans += 1;
        if (tx.category === "pinjaman") loansFound += 1;
      }
    }
    const expected = sortedUnique(c.expectedAnomalies);
    const found = sortedUnique(out.anomalies.map((a) => a.code));
    anomalyHits[c.name] = {
      expected,
      found,
      ok:
        expected.length === found.length &&
        expected.every((x, i) => x === found[i]),
    };
  }

  return {
    categoryAccuracy: total === 0 ? 0 : correct / total,
    pinjamanRecall: loans === 0 ? 1 : loansFound / loans,
    anomalyHits,
  };
}
