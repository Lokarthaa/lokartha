import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { ZodError } from "zod";
import { RuleBasedExtractor } from "../features";
import { generatePersona, PERSONA_IDS } from "../personas";
import { strongInput } from "./fixtures";
import { IcsInputSchema, IcsResultSchema } from "./schemas";
import { scoreIcs, toIcsInput } from "./score";
import type { IcsInput, IcsResult } from "./types";

const bad: [string, Partial<Record<keyof IcsInput, unknown>>][] = [
  ["NaN income", { incomeAll: Number.NaN }],
  ["Infinity income", { incomeConfident: Number.POSITIVE_INFINITY }],
  ["negative expense", { businessExpense: -1 }],
  ["fractional rupiah", { otherDebits: 10.5 }],
  ["unsafe integer", { incomeAll: 2 ** 60 }],
  ["weeklyIncome too short", { weeklyIncome: [1, 2, 3] }],
  ["weeklyIncome too long", { weeklyIncome: new Array<number>(14).fill(1) }],
  [
    "weeklyIncome with NaN",
    { weeklyIncome: new Array<number>(13).fill(Number.NaN) },
  ],
  ["monthlyIncome too short", { monthlyIncome: [1, 2] }],
  ["monthlyIncome too long", { monthlyIncome: [1, 2, 3, 4] }],
  ["weeklySalaryIncome wrong length", { weeklySalaryIncome: [0] }],
  ["activeDaysPerWeek wrong length", { activeDaysPerWeek: [1, 2] }],
  ["activeDays above 7", { activeDaysPerWeek: new Array<number>(13).fill(8) }],
  ["salaryShare above 1", { salaryShare: 1.01 }],
  ["salaryShare below 0", { salaryShare: -0.01 }],
  ["confidence above 1", { avgIncomingConfidence: 1.2 }],
  ["negative payers", { uniquePayersPerMonth: -1 }],
  ["zero salary payment", { salaryPayments: [0] }],
  ["negative negativeMonths", { negativeMonths: -1 }],
  ["unknown anomaly code", { anomalies: [{ code: "NOPE", severity: "high" }] }],
  [
    "duplicate anomaly codes",
    {
      anomalies: [
        { code: "PERIOD_GAP", severity: "high" },
        { code: "PERIOD_GAP", severity: "high" },
      ],
    },
  ],
  ["bad extractor hash", { extractorHash: "0x1234" }],
];

describe("schema and type agree", () => {
  it("IcsInput and IcsResult match their zod schemas", () => {
    expectTypeOf<z.infer<typeof IcsInputSchema>>().toEqualTypeOf<IcsInput>();
    expectTypeOf<z.infer<typeof IcsResultSchema>>().toEqualTypeOf<IcsResult>();
  });
});

describe("IcsInputSchema", () => {
  it("accepts the strong fixture and every persona's aggregates", () => {
    expect(IcsInputSchema.safeParse(strongInput()).success).toBe(true);
    for (const id of PERSONA_IDS) {
      const p = generatePersona(id, 1);
      const f = new RuleBasedExtractor().extract({
        statement: p.statement,
        ...(p.qris ? { qris: p.qris } : {}),
        ...(p.payroll ? { payroll: p.payroll } : {}),
        applicant: p.applicant,
      });
      expect(IcsInputSchema.safeParse(toIcsInput(f)).success).toBe(true);
    }
  });

  it.each(bad)("rejects %s", (_name, override) => {
    expect(
      IcsInputSchema.safeParse({ ...strongInput(), ...override }).success,
    ).toBe(false);
  });

  it("rejects unknown keys such as credit data", () => {
    expect(
      IcsInputSchema.safeParse({
        ...strongInput(),
        ideb: { collectibility: 5 },
      }).success,
    ).toBe(false);
  });
});

describe("scoreIcs input validation", () => {
  it.each(bad)("throws a ZodError for %s", (_name, override) => {
    const input = { ...strongInput(), ...override } as unknown as IcsInput;
    expect(() => scoreIcs(input)).toThrow(ZodError);
  });

  it("still scores valid input", () => {
    expect(scoreIcs(strongInput()).grade).toBe("A");
  });
});

describe("IcsResultSchema", () => {
  it("accepts the result for every persona", () => {
    for (const id of PERSONA_IDS) {
      const p = generatePersona(id, 1);
      const f = new RuleBasedExtractor().extract({
        statement: p.statement,
        ...(p.qris ? { qris: p.qris } : {}),
        ...(p.payroll ? { payroll: p.payroll } : {}),
        applicant: p.applicant,
      });
      const result = scoreIcs(toIcsInput(f));
      expect(IcsResultSchema.safeParse(result).success).toBe(true);
    }
  });

  it("rejects a limit that is not a multiple of Rp100.000", () => {
    const ok = scoreIcs(strongInput());
    expect(IcsResultSchema.safeParse({ ...ok, limit: 1_234_567 }).success).toBe(
      false,
    );
    expect(IcsResultSchema.safeParse({ ...ok, score: 101 }).success).toBe(
      false,
    );
    expect(IcsResultSchema.safeParse({ ...ok, grade: "E" }).success).toBe(
      false,
    );
  });
});
