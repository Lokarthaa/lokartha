import { describe, expect, it } from "vitest";
import { IdebReport } from "./ideb";

const facility = {
  lender: "KREDIT SIGAP TIRUAN",
  type: "kredit_modal_kerja",
  outstanding: 5_000_000,
  collectibility: 3,
  daysPastDue: 95,
};

describe("IdebReport", () => {
  it("accepts a report with a facility", () => {
    expect(IdebReport.parse({ facilities: [facility] }).facilities).toEqual([
      facility,
    ]);
  });

  it("accepts an empty report", () => {
    expect(IdebReport.safeParse({ facilities: [] }).success).toBe(true);
  });

  it.each([0, 6, 2.5])("rejects collectibility %s", (collectibility) => {
    expect(
      IdebReport.safeParse({ facilities: [{ ...facility, collectibility }] })
        .success,
    ).toBe(false);
  });

  it("rejects negative days past due and fractional outstanding", () => {
    expect(
      IdebReport.safeParse({ facilities: [{ ...facility, daysPastDue: -1 }] })
        .success,
    ).toBe(false);
    expect(
      IdebReport.safeParse({
        facilities: [{ ...facility, outstanding: 1.5 }],
      }).success,
    ).toBe(false);
  });
});
