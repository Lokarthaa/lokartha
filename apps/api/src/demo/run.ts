import { failureMessage, type Scenario, type ScenarioResult } from "./scenario";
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
  for (const scenario of scenarios) {
    stack.narrator.scenario(scenario.name);
    try {
      results.push(await scenario.run(stack));
    } catch (thrown) {
      const error = failureMessage(thrown);
      results.push({ name: scenario.name, ok: false, figures: {}, error });
    }
  }
  stack.narrator.summary(results);
  return results;
}
