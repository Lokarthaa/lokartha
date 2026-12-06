import { describe, expect, it } from "vitest";
import { jevExtractorOf } from "./jev";

describe("jevExtractorOf", () => {
  it("is off without a configuration, so scoring uses the rules", () => {
    expect(jevExtractorOf({}).enabled).toBe(false);
    expect(jevExtractorOf({ jev: null }).enabled).toBe(false);
  });

  it("is on with a configuration", () => {
    const extractor = jevExtractorOf({
      jev: {
        apiKey: "test-key",
        baseUrl: "https://jev.test/v1",
        model: "test-model",
        timeoutMs: 1000,
      },
    });
    expect(extractor.enabled).toBe(true);
  });
});
