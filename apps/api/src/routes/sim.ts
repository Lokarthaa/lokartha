import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { LOCAL_CHAIN_ID } from "../chain/dev-keys";
import type { ApiConfig } from "../config";
import { ApiError, InvalidRequest } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { logger } from "../logger";
import { audit } from "../services/audit";
import { increaseChainTime, reconcileSimChain } from "../services/sim-chain";
import type { SimClock } from "../services/sim-clock";
import { runSimDay, type SimDayResult } from "../services/sim-day";
import { requireAdmin } from "./admin";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const Advance = z.strictObject({
  days: z.number().int().min(0).max(120).optional(),
  hours: z.number().int().min(0).max(23).optional(),
});
const RunDay = z.enum(["true", "false"]).optional();

/** Runs one task at a time, so a reconcile and the advance after it never interleave. */
function serializer(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** A chain failure leaves the two clocks apart; the next advance reconciles them. */
async function onChain<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    logger.warn("sim_chain_out_of_sync", {
      reason: error instanceof Error ? error.name : "unknown",
    });
    throw new ApiError(502, "SIM_CHAIN_OUT_OF_SYNC");
  }
}

/**
 * Admin only, and only when `ALLOW_SIM_CLOCK=true`: move the simulated clock
 * forward by days and hours, and run the simulated day the clock is on. On the
 * local chain the block time follows the clock, so the contract's own day
 * counts agree with the API's.
 */
export function simRoutes(deps: {
  config: ApiConfig;
  clock: SimClock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const local = config.chain.chainId === LOCAL_CHAIN_ID;
  const serialized = serializer();
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  function requireSimAdmin(c: Context<AppEnv>): void {
    requireAdmin(c);
    if (config.allowSimClock !== true) {
      throw new ApiError(404, "SIM_CLOCK_DISABLED");
    }
  }

  /** Runs the day the clock is on and records that it was run. */
  async function dayRun(c: Context<AppEnv>): Promise<SimDayResult> {
    const db = c.var.db;
    const result = await runSimDay({
      db,
      client,
      clock,
      token: config.chain.deployments.mockIdrx,
    });
    await audit(db, {
      actorUserId: c.var.user.id,
      action: "sim.day_run",
      objectType: "sim_clock",
      objectId: "1",
      meta: {
        day: result.day,
        loans: result.loans,
        repaymentsQueued: result.repaymentsQueued,
        incomeCredited: result.incomeCredited,
      },
    });
    return result;
  }

  return new Hono<AppEnv>()
    .post("/admin/sim/advance", limitBody(), limiter, async (c) => {
      requireSimAdmin(c);
      const runDay = RunDay.safeParse(c.req.query("runDay"));
      if (!runDay.success) throw new InvalidRequest();
      const body = await parseBody(c, Advance);
      const ms = (body.days ?? 0) * DAY_MS + (body.hours ?? 0) * HOUR_MS;
      if (ms <= 0) throw new InvalidRequest();
      const db = c.var.db;
      return serialized(async () => {
        if (local)
          await onChain(() => reconcileSimChain({ db, clock, client }));
        const offsetMs = await db.transaction(async (tx) => {
          const offset = await clock.advance(tx, ms);
          await audit(tx, {
            actorUserId: c.var.user.id,
            action: "sim.clock_advanced",
            objectType: "sim_clock",
            objectId: "1",
            meta: { ms },
          });
          return offset;
        });
        await clock.refresh();
        if (local) await onChain(() => increaseChainTime(client, ms / 1000));
        const day = runDay.data === "true" ? await dayRun(c) : undefined;
        return c.json({
          nowMs: clock.nowMs(),
          offsetMs,
          ...(day ? { day } : {}),
        });
      });
    })
    .post("/admin/sim/day", limitBody(), limiter, async (c) => {
      requireSimAdmin(c);
      return c.json(await serialized(() => dayRun(c)));
    });
}
