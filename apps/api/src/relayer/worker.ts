import { logger } from "../logger";
import { drain, type RelayerDeps } from "./drain";

export interface RelayerWorker {
  /** Stops the schedule and waits for a drain in progress. */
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
  const tick = (): void => {
    if (running) return;
    running = drain(deps)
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
      await running;
    },
  };
}
