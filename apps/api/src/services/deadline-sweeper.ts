import { logger } from "../logger";
import { executeDueChanges, settleRevertedChanges } from "./change-sweep";
import {
  executeDueRecoveries,
  settleRevertedRecoveries,
} from "./recovery-sweep";
import {
  executeDueWithdrawals,
  requeueSignedRequests,
  type SweepDeps,
  settleRevertedWithdrawals,
  sweepReads,
} from "./withdrawal-sweep";

export type { SweepDeps } from "./withdrawal-sweep";

/** One thing the sweeper looks at: a name for the log, and a step that returns how many rows it changed. */
interface SweepStep {
  name: string;
  run: (deps: SweepDeps) => Promise<number>;
}

/**
 * What the sweeper does, in order. The steps that read why a reverted call
 * failed come first, so the steps that queue executions see the state they
 * left.
 */
const STEPS: readonly SweepStep[] = [
  { name: "withdrawal_reverts", run: settleRevertedWithdrawals },
  { name: "change_reverts", run: settleRevertedChanges },
  { name: "recovery_reverts", run: settleRevertedRecoveries },
  { name: "withdrawal_requests", run: requeueSignedRequests },
  { name: "withdrawal_executions", run: executeDueWithdrawals },
  { name: "change_executions", run: executeDueChanges },
  { name: "recovery_executions", run: executeDueRecoveries },
];

/** Rows each step changed, by its name. */
export type SweepResult = Record<string, number>;

/**
 * Runs on its own cadence in the relayer worker (after a drain) and at the end
 * of every simulated day: queues what the pool's delays have made due
 * (compared with the chain's own latest block time, since the pool does) and
 * settles what reverted. It skips the pools that are paused, and queues
 * idempotently, so running it again changes nothing. The chain's time and each
 * pool's pause are read once per sweep and shared by the steps. A step that
 * fails is logged and does not stop the others: the next run does it again.
 */
export async function sweepDeadlines(deps: SweepDeps): Promise<SweepResult> {
  const result: SweepResult = {};
  const shared: SweepDeps = { ...deps, reads: sweepReads(deps.client) };
  for (const step of STEPS) {
    try {
      result[step.name] = await step.run(shared);
    } catch (error) {
      result[step.name] = 0;
      logger.error("deadline_sweep_failed", {
        step: step.name,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return result;
}
