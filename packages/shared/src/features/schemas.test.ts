import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { generatePersona, PERSONA_IDS } from "../personas";
import type { AnomalyCode } from "./anomalies";
import type { ExtractedFeatures } from "./rule-based";
import { RuleBasedExtractor } from "./rule-based";
import { type AnomalyCodeSchema, ExtractedFeaturesSchema } from "./schemas";

describe("ExtractedFeaturesSchema", () => {
  it("matches the TypeScript types", () => {
    expectTypeOf<
      z.infer<typeof AnomalyCodeSchema>
    >().toEqualTypeOf<AnomalyCode>();
    expectTypeOf<
      z.infer<typeof ExtractedFeaturesSchema>
    >().toEqualTypeOf<ExtractedFeatures>();
  });

  function extract(id: (typeof PERSONA_IDS)[number]): ExtractedFeatures {
    const p = generatePersona(id, 1);
    return new RuleBasedExtractor().extract({
      statement: p.statement,
      ...(p.qris ? { qris: p.qris } : {}),
      ...(p.payroll ? { payroll: p.payroll } : {}),
      applicant: p.applicant,
    });
  }

  it.each([...PERSONA_IDS])("accepts the extractor output for %s", (id) => {
    const result = ExtractedFeaturesSchema.safeParse(extract(id));
    expect(result.error?.issues ?? []).toStrictEqual([]);
  });

  it("rejects wrong lengths, bad shares and duplicate anomaly codes", () => {
    const f = extract("warung_qris_lancar");
    const parse = (v: unknown) => ExtractedFeaturesSchema.safeParse(v).success;
    expect(
      parse({ ...f, inferred: { ...f.inferred, weeklyIncome: [1] } }),
    ).toBe(false);
    expect(
      parse({ ...f, inferred: { ...f.inferred, monthlyIncome: [1, 2] } }),
    ).toBe(false);
    expect(parse({ ...f, inferred: { ...f.inferred, salaryShare: 1.5 } })).toBe(
      false,
    );
    expect(
      parse({ ...f, inferred: { ...f.inferred, incomeAll: Number.NaN } }),
    ).toBe(false);
    const a = {
      code: "PERIOD_GAP" as const,
      severity: "high" as const,
      evidence: {},
    };
    expect(parse({ ...f, anomalies: [a, a] })).toBe(false);
    expect(parse({ ...f, outputHash: "0x1" })).toBe(false);
  });
});
