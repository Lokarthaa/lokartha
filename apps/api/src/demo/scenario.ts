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

/** One story the demo tells on the shared stack: it returns its figures, or throws. */
export interface Scenario {
  name: string;
  run(stack: DemoStack): Promise<Figures>;
}
