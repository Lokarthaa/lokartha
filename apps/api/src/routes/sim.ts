import { Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { LOCAL_CHAIN_ID } from "../chain/dev-keys";
import type { ApiConfig } from "../config";
import { ApiError, InvalidRequest } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { audit } from "../services/audit";
import type { SimClock } from "../services/sim-clock";
import { requireAdmin } from "./admin";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const Advance = z.strictObject({
  days: z.number().int().min(0).max(120).optional(),
  hours: z.number().int().min(0).max(23).optional(),
});

/** A JSON-RPC call the typed client does not know: the anvil time controls. */
type RawRequest = (args: {
  method: string;
  params: unknown[];
}) => Promise<unknown>;

/** Move a local chain's block time forward by `seconds` and mine a block at the new time. */
async function advanceChain(
  client: PublicClient,
  seconds: number,
): Promise<void> {
  const request = client.request as RawRequest;
  await request({ method: "evm_increaseTime", params: [seconds] });
  await request({ method: "evm_mine", params: [] });
}

/**
 * Admin only, and only when `ALLOW_SIM_CLOCK=true`: move the simulated clock
 * forward by days and hours. On the local chain the block time follows, so
 * the contract's own day counts agree with the API's.
 */
export function simRoutes(deps: {
  config: ApiConfig;
  clock: SimClock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>().post(
    "/admin/sim/advance",
    limitBody(),
    limiter,
    async (c) => {
      requireAdmin(c);
      if (config.allowSimClock !== true) {
        throw new ApiError(404, "SIM_CLOCK_DISABLED");
      }
      const body = await parseBody(c, Advance);
      const ms = (body.days ?? 0) * DAY_MS + (body.hours ?? 0) * HOUR_MS;
      if (ms <= 0) throw new InvalidRequest();
      const offsetMs = await c.var.db.transaction(async (tx) => {
        const next = await clock.advance(tx, ms);
        await audit(tx, {
          actorUserId: c.var.user.id,
          action: "sim.clock_advanced",
          objectType: "sim_clock",
          objectId: "1",
          meta: { ms },
        });
        return next;
      });
      await clock.refresh();
      if (config.chain.chainId === LOCAL_CHAIN_ID) {
        await advanceChain(client, ms / 1000);
      }
      return c.json({ nowMs: clock.nowMs(), offsetMs });
    },
  );
}
