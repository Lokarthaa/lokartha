import { logger } from "../logger";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { drain, type RelayerDeps } from "./drain";

export interface RelayerWorker {
  /** Stops the schedule, tells a drain in progress to finish its current job and stop, and waits for it. */
  stop(): Promise<void>;
}

/** How often the deadline sweeper runs when nothing says otherwise (ms). */
export const DEFAULT_SWEEP_INTERVAL_MS = 15_000;

/**
 * Runs `drain` every `pollMs`, and the deadline sweeper after a drain once
 * `sweepMs` have passed since it last ran (a sweep reads the chain, a drain
 * only looks at the queue). A run never starts while the previous one is still
 * going, so at most one drain is active in this process.
 */
export function startRelayerWorker(
  deps: RelayerDeps,
  pollMs: number,
  sweepMs: number = DEFAULT_SWEEP_INTERVAL_MS,
): RelayerWorker {
  let running: Promise<void> | undefined;
  // Tells a drain in progress to stop after the job it is on.
  const stopping = new AbortController();
  const live: RelayerDeps = { ...deps, signal: stopping.signal };
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  const tick = (): void => {
    if (running || stopping.signal.aborted) return;
    // After the drain, which has just settled what the chain mined: what the
    // sweep queues is sent by the next one.
    running = drain(live)
      .then(async (result) => {
        const total = Object.values(result).reduce((a, b) => a + b, 0);
        if (total > 0) logger.info("relayer_drained", { ...result });
        if (stopping.signal.aborted || Date.now() - lastSweepAt < sweepMs) {
          return;
        }
        lastSweepAt = Date.now();
        await sweepDeadlines({
          db: deps.db,
          client: deps.clients.public,
          clock: deps.clock,
        });
      })
      .catch((error: unknown) => {
        logger.error("relayer_drain_failed", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, pollMs);
  return {
    async stop() {
      clearInterval(timer);
      stopping.abort();
      await running;
    },
  };
}
