import type { Scenario, ScenarioResult } from "./scenario";
import type { DemoStack } from "./stack";

/**
 * Runs the scenarios in order on the stack, prints the summary table and
 * returns the results. A scenario that throws counts as failed, and the ones
 * after it still run.
 */
export async function runDemo(
  stack: DemoStack,
  scenarios: Scenario[],
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const { name, run } of scenarios) {
    stack.narrator.scenario(name);
    try {
      results.push({ name, ok: true, figures: await run(stack) });
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown.message : String(thrown);
      results.push({ name, ok: false, figures: {}, error });
    }
  }
  stack.narrator.summary(results);
  return results;
}
