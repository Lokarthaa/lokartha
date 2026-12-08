import {
  combineHistory,
  type ExtractedFeatures,
  type ExtractorInput,
  olderInput,
} from "../features";
import type { AsyncFeatureExtractor } from "./extractor";

/** Six months of features, each window refined by `extractor` on its own (see `extractHistory`). */
export async function extractHistoryAsync(
  extractor: AsyncFeatureExtractor,
  input: ExtractorInput,
): Promise<ExtractedFeatures> {
  // Both halves at once: the wait is the slower model call, not the sum.
  const [recent, older] = await Promise.all([
    extractor.extractAsync(input),
    extractor.extractAsync(olderInput(input)),
  ]);
  return combineHistory(recent.features, older.features);
}
