import {
  addDays,
  BankStatement,
  generatePersona,
  PERSONA_APPLICATION_DATE,
  QrisSettlements,
} from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { personaOn } from "./persona-time";

const CHOICE = { id: "warung_qris_lancar", seed: 1 } as const;

describe("personaOn", () => {
  it("leaves the data alone on the personas' own date", () => {
    expect(personaOn(CHOICE, PERSONA_APPLICATION_DATE)).toEqual(
      generatePersona(CHOICE.id, CHOICE.seed),
    );
  });

  it("moves every date by the same days and keeps the data valid", () => {
    const date = addDays(PERSONA_APPLICATION_DATE, 56);
    const base = generatePersona(CHOICE.id, CHOICE.seed);
    const moved = personaOn(CHOICE, date);

    expect(moved.statement.periodEnd).toBe(addDays(date, -1));
    expect(moved.applicant.applicationDate).toBe(date);
    expect(moved.statement.transactions).toHaveLength(
      base.statement.transactions.length,
    );
    expect(moved.statement.transactions[0]).toMatchObject({
      date: addDays(base.statement.transactions[0]?.date ?? "", 56),
      amount: base.statement.transactions[0]?.amount,
    });
    expect(moved.qris?.settlements.at(-1)?.date).toBe(
      addDays(base.qris?.settlements.at(-1)?.date ?? "", 56),
    );
    expect(BankStatement.safeParse(moved.statement).success).toBe(true);
    expect(QrisSettlements.safeParse(moved.qris).success).toBe(true);
  });
});
