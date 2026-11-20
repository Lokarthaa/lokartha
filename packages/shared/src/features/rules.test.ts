import { describe, expect, it } from "vitest";
import { hashCanonical } from "../canonical";
import { RuleBasedExtractor } from "./rule-based";
import {
  EXTRACTOR_RULES_HASH,
  EXTRACTOR_RULES_V1,
  EXTRACTOR_RULES_VERSION,
} from "./rules";
import { WINDOW_DAYS, WINDOW_WEEKS } from "./window";

/**
 * Append-only: every released extractor rules version and the hash of its rules. Never edit or
 * delete an entry. Changing any threshold, window, confidence or keyword list changes the hash,
 * so the test below fails until `EXTRACTOR_RULES_VERSION` is bumped and a new entry is added.
 */
const REGISTRY: Readonly<Record<string, string>> = {
  "rules-1.1.0":
    "0xdbe78e8ff0f41b590dc1610051a837f24ad9904cbbd16b2892f2e72eb742579c",
};

describe("extractor rules", () => {
  it("the current version is registered with the current hash", () => {
    expect(Object.keys(REGISTRY)).toContain(EXTRACTOR_RULES_VERSION);
    expect(hashCanonical(EXTRACTOR_RULES_V1)).toBe(
      REGISTRY[EXTRACTOR_RULES_VERSION],
    );
    expect(EXTRACTOR_RULES_HASH).toBe(REGISTRY[EXTRACTOR_RULES_VERSION]);
  });

  it("is the model version of the extractor and appears in its output", () => {
    expect(EXTRACTOR_RULES_VERSION).toBe("rules-1.1.0");
    expect(new RuleBasedExtractor().modelVersion).toBe(EXTRACTOR_RULES_VERSION);
  });

  it("ties the window to the single window constants", () => {
    expect(EXTRACTOR_RULES_V1.window.days).toBe(WINDOW_DAYS);
    expect(EXTRACTOR_RULES_V1.window.weeks).toBe(WINDOW_WEEKS);
  });
});
