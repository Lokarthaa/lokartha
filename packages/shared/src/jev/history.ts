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
  const recent = await extractor.extractAsync(input);
  const older = await extractor.extractAsync(olderInput(input));
  return combineHistory(recent.features, older.features);
}
