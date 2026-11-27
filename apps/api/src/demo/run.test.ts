import { describe, expect, it } from "vitest";
import { createNarrator } from "./narrate";
import { runDemo } from "./run";
import type { Scenario } from "./scenario";
import type { DemoStack } from "./stack";

const stack = { narrator: createNarrator({ quiet: true }) } as DemoStack;

describe("runDemo", () => {
  it("runs on after a scenario that throws and reports it failed", async () => {
    const scenarios: Scenario[] = [
      {
        name: "rusak",
        run: async () => {
          throw new Error("ledakan");
        },
      },
      {
        name: "baik",
        run: async () => ({ name: "baik", ok: true, figures: { a: "1" } }),
      },
    ];
    expect(await runDemo(stack, scenarios)).toEqual([
      { name: "rusak", ok: false, figures: {}, error: "ledakan" },
      { name: "baik", ok: true, figures: { a: "1" } },
    ]);
  });
});
