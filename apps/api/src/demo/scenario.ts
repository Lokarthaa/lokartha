import type { DemoStack } from "./stack";

/** The key figures a scenario reports, by label, already formatted for reading. */
export type Figures = Record<string, string>;

export interface ScenarioResult {
  name: string;
  ok: boolean;
  figures: Figures;
  /** Why the scenario failed. */
  error?: string;
}

/** One story the demo tells on the shared stack. */
export interface Scenario {
  name: string;
  run(stack: DemoStack): Promise<ScenarioResult>;
}

/** The message of whatever a scenario threw. */
export function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs a scenario's body: its figures make an ok result, and anything it
 * throws makes a failed one that carries the message.
 */
export async function attempt(
  name: string,
  body: () => Promise<Figures>,
): Promise<ScenarioResult> {
  try {
    return { name, ok: true, figures: await body() };
  } catch (thrown) {
    const error = failureMessage(thrown);
    return { name, ok: false, figures: {}, error };
  }
}
