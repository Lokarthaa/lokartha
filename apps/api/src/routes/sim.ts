import {
  MAX_RUN_DAYS,
  RunDayQuery,
  SimAdvanceBody,
  SimAdvanced,
  SimClockRead,
  SimDayResult as SimDayResultSchema,
} from "@lokartha/shared";
import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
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
import { DAY_MS } from "../util/time";
import { requireAdmin } from "./admin";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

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
 * What `/admin/sim/*` answers when the API runs without a simulated clock: an
 * admin is told it is off (404 `SIM_CLOCK_DISABLED`), anyone else gets the
 * usual answer for an unknown route.
 */
export function simDisabledRoutes(): Hono<AppEnv> {
  return new Hono<AppEnv>().all("/admin/sim/*", (c) => {
    requireAdmin(c);
    throw new ApiError(404, "SIM_CLOCK_DISABLED");
  });
}

/**
 * Admin only, and only when `ALLOW_SIM_CLOCK=true`: read the simulated clock
 * (its time, its offset and the chain's latest block time), move it forward by
 * days and hours, and run the simulated day the clock is on. On the
 * local chain the block time follows the clock, so the contract's own day
 * counts agree with the API's.
 *
 * An advance is not idempotent: a client that did not see the response (a
 * timeout, a dropped connection) must read where the clock stands before it
 * sends the same advance again, or the clock moves twice. With `runDay=true` an advance is capped at
 * `MAX_RUN_DAYS` days so one request stays within the server's idle timeout.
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
        refunded: result.refunded,
        casesUpdated: result.casesUpdated,
        notificationsWritten: result.notificationsWritten,
        failed: result.failed,
        reconciled: result.reconciled,
        alarmsOpened: result.alarmsOpened,
        reconcileFailed: result.reconcileFailed,
      },
    });
    return result;
  }

  /** Moves the clock, and on a local chain its block time, forward by `ms`. */
  async function step(c: Context<AppEnv>, ms: number): Promise<number> {
    const db = c.var.db;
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
    return offsetMs;
  }

  const reconcile = (c: Context<AppEnv>): Promise<void> =>
    local
      ? onChain(() => reconcileSimChain({ db: c.var.db, clock, client }))
      : Promise.resolve();

  return new Hono<AppEnv>()
    .get("/admin/sim/clock", limitBody(), async (c) => {
      requireSimAdmin(c);
      await clock.refresh();
      const latest = await onChain(() => client.getBlock());
      return c.json(
        SimClockRead.parse({
          nowMs: clock.nowMs(),
          offsetMs: clock.offsetMs(),
          chainTimeMs: Number(latest.timestamp) * 1000,
        }),
      );
    })
    .post("/admin/sim/advance", limitBody(), limiter, async (c) => {
      requireSimAdmin(c);
      const runDay = RunDayQuery.safeParse(c.req.query("runDay"));
      if (!runDay.success) throw new InvalidRequest();
      const body = await parseBody(c, SimAdvanceBody);
      const ms = (body.days ?? 0) * DAY_MS + (body.hours ?? 0) * HOUR_MS;
      if (ms <= 0) throw new InvalidRequest();
      if (runDay.data === "true" && (body.days ?? 0) > MAX_RUN_DAYS) {
        throw new InvalidRequest();
      }
      return serialized(async () => {
        await reconcile(c);
        if (runDay.data !== "true") {
          const offsetMs = await step(c, ms);
          return c.json(SimAdvanced.parse({ nowMs: clock.nowMs(), offsetMs }));
        }
        // One day at a time, so no day of the span goes unsold; the hours
        // left over make a last, shorter step.
        const days: SimDayResult[] = [];
        let offsetMs = 0;
        for (let left = ms; left > 0; left -= DAY_MS) {
          offsetMs = await step(c, Math.min(DAY_MS, left));
          days.push(await dayRun(c));
        }
        return c.json(
          SimAdvanced.parse({ nowMs: clock.nowMs(), offsetMs, days }),
        );
      });
    })
    .post("/admin/sim/day", limitBody(), limiter, async (c) => {
      requireSimAdmin(c);
      return c.json(
        SimDayResultSchema.parse(
          await serialized(async () => {
            await reconcile(c);
            return dayRun(c);
          }),
        ),
      );
    });
}
