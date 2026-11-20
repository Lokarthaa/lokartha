import { describe, expect, expectTypeOf, it } from "vitest";
import { ANOMALY_CODES } from "../features";
import { strongInput } from "./fixtures";
import { makeReason } from "./reasons";
import { scoreIcs } from "./score";
import { REASON_CODES, type Reason, type ReasonCode } from "./types";

const RAW_CODE = /[A-Z]{2,}_[A-Z_]+/;

describe("reasons", () => {
  it("types Reason.code with the exported ReasonCode union", () => {
    expectTypeOf<Reason["code"]>().toEqualTypeOf<ReasonCode>();
    expect(REASON_CODES).toContain("GRADE_D_BLOCKED");
    expect(REASON_CODES).toContain("GRADE_D_LOW_SCORE");
  });

  it("builds a message for every reason code, none with a raw code in it", () => {
    for (const code of REASON_CODES) {
      const r = makeReason(code, {
        severity: "high",
        avgConfidence: 0.7,
        maxGrade: "C",
        anomaly: "CIRCULAR_TRANSFER",
        score: 42.5,
        months: 2,
        sourceCount: 1,
        fromLimit: 5_000_000,
        toLimit: 3_000_000,
        capPercent: 30,
        maxLimit: 25_000_000,
        limit: 1_000_000,
        minimum: 2_000_000,
      });
      expect(r.code).toBe(code);
      expect(r.message).not.toMatch(RAW_CODE);
      expect(r.message).not.toMatch(/\b\d+\.\d{1,2}\b/);
    }
  });

  it("labels every anomaly code in the cap message", () => {
    for (const anomaly of ANOMALY_CODES) {
      const r = makeReason("GRADE_CAPPED_BY_ANOMALY", {
        maxGrade: "C",
        anomaly,
      });
      expect(r.message).not.toContain(anomaly);
      expect(r.message).toMatch(/anomali [a-z]/);
      expect(r.params.anomaly).toBe(anomaly);
    }
  });

  it("writes decimals with a comma", () => {
    expect(
      makeReason("LOW_CONFIDENCE", { severity: "medium", avgConfidence: 0.799 })
        .message,
    ).toContain("0,799");
    expect(makeReason("STABILITY_WEAK", { score: 58.1 }).message).toContain(
      "58,1",
    );
    expect(makeReason("CASHFLOW_WEAK", { score: 40 }).message).toContain("40");
  });

  it("separates grade D by blocking anomaly from grade D by low score", () => {
    const blocked = scoreIcs(
      strongInput({
        anomalies: [{ code: "ACCOUNT_REUSED", severity: "blocking" }],
      }),
    );
    const codes = (r: { reasons: Reason[] }) => r.reasons.map((x) => x.code);
    expect(blocked.grade).toBe("D");
    expect(codes(blocked)).toContain("GRADE_D_BLOCKED");
    expect(codes(blocked)).not.toContain("GRADE_D_LOW_SCORE");
    const blockedMessage = blocked.reasons.find(
      (r) => r.code === "GRADE_D_BLOCKED",
    )?.message;
    expect(blockedMessage).toContain("anomali");
    expect(blockedMessage).not.toMatch(/Skor \d/);

    const weak = scoreIcs(
      strongInput({
        weeklyIncome: new Array<number>(13).fill(0),
        monthlyIncome: [0, 0, 0],
        incomeConfident: 0,
        incomeAll: 0,
        businessExpense: 0,
        uniquePayersPerMonth: 0,
      }),
    );
    expect(weak.grade).toBe("D");
    expect(codes(weak)).toContain("GRADE_D_LOW_SCORE");
    expect(codes(weak)).not.toContain("GRADE_D_BLOCKED");
    expect(
      weak.reasons.find((r) => r.code === "GRADE_D_LOW_SCORE")?.message,
    ).toContain("Skor");
  });

  it("no message of a full scoring run carries a raw anomaly or reason code", () => {
    const r = scoreIcs(
      strongInput({
        anomalies: [
          { code: "CIRCULAR_TRANSFER", severity: "high" },
          { code: "LOW_CONFIDENCE", severity: "medium" },
        ],
        avgIncomingConfidence: 0.75,
        sourceCount: 1,
      }),
    );
    for (const reason of r.reasons) {
      expect(reason.message).not.toMatch(RAW_CODE);
    }
  });
});
