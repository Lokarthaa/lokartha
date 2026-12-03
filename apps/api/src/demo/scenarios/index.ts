import type { Scenario } from "../scenario";
import { defaulted } from "./default";
import { happyPath } from "./happy-path";
import { heldDeposit } from "./held-deposit";
import { kol3Rejected } from "./kol3-rejected";
import { rogueOperator } from "./rogue-operator";
import { withdrawNoSupervisor } from "./withdraw-no-supervisor";

/**
 * The demo's six scenarios, in the order they run on one stack. Each makes
 * its own koperasi, so none needs another to have run first; the ones that
 * need fresh evidence take it dated for the day the clock is on.
 */
export const SCENARIOS: Scenario[] = [
  happyPath,
  kol3Rejected,
  defaulted,
  rogueOperator,
  withdrawNoSupervisor,
  heldDeposit,
];
