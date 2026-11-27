import { addDays, BankStatement, generatePersona } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { rollStatement } from "./roll";
import { get, harness, login } from "./test-harness";

const statement = generatePersona("warung_qris_lancar", 1).statement;

describe("rollStatement", () => {
  it("moves by whole weeks to end within the last week", () => {
    const today = "2027-03-03";
    const rolled = rollStatement(statement, today);
    const days =
      (Date.parse(rolled.periodEnd) - Date.parse(statement.periodEnd)) /
      86_400_000;
    expect(days % 7).toBe(0);
    expect(rolled.periodEnd < today).toBe(true);
    expect(rolled.periodEnd >= addDays(today, -7)).toBe(true);
    expect(rolled.periodStart).toBe(addDays(statement.periodStart, days));
    expect(rolled.transactions[0]).toEqual({
      ...statement.transactions[0],
      date: addDays(statement.transactions[0]?.date ?? "", days),
    });
    expect(BankStatement.safeParse(rolled).success).toBe(true);
  });

  it("leaves a recent statement alone", () => {
    expect(rollStatement(statement, addDays(statement.periodEnd, 3))).toBe(
      statement,
    );
  });
});

describe("the bank service", () => {
  it("serves statements ending last week when rolling is on", async () => {
    const { app, config } = harness({ rollToToday: true });
    const today = new Date(config.now?.() ?? 0).toISOString().slice(0, 10);
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const body = (await (
      await get(app, "/bank/api/statement", cookie)
    ).json()) as { periodEnd: string };
    expect(body.periodEnd >= addDays(today, -7)).toBe(true);
    expect(body.periodEnd < today).toBe(true);
  });

  it("serves the generated dates when rolling is off", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const body = await (await get(app, "/bank/api/statement", cookie)).json();
    expect(body).toEqual(statement);
  });
});
