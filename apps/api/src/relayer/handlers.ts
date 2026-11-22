import type { DbTransaction } from "../db/client";
import type { JobKind, JobReceipt, JobRow } from "./jobs";

/**
 * Runs when a job of its kind is confirmed, in the DB transaction that marks
 * it confirmed (status and receipt are already stored when it runs, and the
 * job it is given is that row): if it throws, neither the handler's writes nor
 * the status change are kept.
 */
export type JobHandler = (
  tx: DbTransaction,
  job: JobRow,
  receipt: JobReceipt,
) => Promise<void>;

/** The handlers of one app instance (never module-global, so tests stay apart). */
export type HandlerRegistry = Map<JobKind, JobHandler>;

export function createHandlerRegistry(): HandlerRegistry {
  return new Map();
}

export function registerHandler(
  registry: HandlerRegistry,
  kind: JobKind,
  handler: JobHandler,
): void {
  if (registry.has(kind))
    throw new Error(`handler for ${kind} already registered`);
  registry.set(kind, handler);
}
