import { describe, expect, it } from "vitest";
import { NOTIFICATION_KINDS } from "../db/schema";
import { stageFor } from "./collections";
import { messageFor } from "./notifier";

describe("stageFor", () => {
  it.each([
    [0, "current"],
    [1, "reminder"],
    [7, "reminder"],
    [8, "field_visit"],
    [30, "field_visit"],
    [31, "restructure_option"],
    [60, "restructure_option"],
    [61, "late"],
    [90, "late"],
    [91, "default_ready"],
    [400, "default_ready"],
  ])("puts %i days past due at %s", (daysPastDue, stage) => {
    expect(stageFor(daysPastDue)).toBe(stage);
  });
});

describe("messageFor", () => {
  it("is short plain Indonesian for every kind, without digits other than the days", () => {
    for (const kind of NOTIFICATION_KINDS) {
      for (const audience of ["borrower", "officer"] as const) {
        const message = messageFor(kind, 12, audience);
        expect(message.length).toBeGreaterThan(10);
        expect(message.length).toBeLessThanOrEqual(120);
        expect(message.replace(/12/g, "")).not.toMatch(/\d/);
      }
    }
  });

  it("tells a borrower how late the installment is", () => {
    expect(messageFor("reminder_overdue", 3, "borrower")).toBe(
      "Cicilan terlambat 3 hari. Mohon segera dibayar.",
    );
  });
});
