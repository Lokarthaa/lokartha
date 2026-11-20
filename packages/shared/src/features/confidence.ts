/** Confidence is compared in whole basis points (8000 = 0.80) so float drift cannot flip a threshold. */
export const CONFIDENCE_SCALE = 10_000;

/** Rounds a confidence in [0, 1] to 4 decimals (whole basis points). */
export function roundConfidence(confidence: number): number {
  return Math.round(confidence * CONFIDENCE_SCALE) / CONFIDENCE_SCALE;
}
