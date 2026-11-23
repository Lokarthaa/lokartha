import { logger } from "../logger";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { drain, type RelayerDeps } from "./drain";

export interface RelayerWorker {
  /** Stops the schedule, tells a drain in progress to finish its current job and stop, and waits for it. */
  stop(): Promise<void>;
}

/**
 * Runs `drain` every `pollMs`. A run never starts while the previous one is
 * still going, so at most one drain is active in this process.
 */
export function startRelayerWorker(
  deps: RelayerDeps,
  pollMs: number,
): RelayerWorker {
  let running: Promise<void> | undefined;
  // Tells a drain in progress to stop after the job it is on.
  const stopping = new AbortController();
  const live: RelayerDeps = { ...deps, signal: stopping.signal };
  const tick = (): void => {
    if (running || stopping.signal.aborted) return;
    // What the delays made due is queued first, so this drain already sends it.
    running = sweepDeadlines({
      db: deps.db,
      client: deps.clients.public,
      clock: deps.clock,
    })
      .then(() => drain(live))
      .then((result) => {
        const total = Object.values(result).reduce((a, b) => a + b, 0);
        if (total > 0) logger.info("relayer_drained", { ...result });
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
