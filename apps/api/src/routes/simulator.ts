import {
  floorRupiah,
  projectPoolYield,
  SimulatorQuery,
  SimulatorResult,
  toUnits,
} from "@lokartha/shared";
import { Hono } from "hono";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import { InvalidRequest } from "../errors";
import { limitBody, rateLimit } from "../http";

const MAX_PER_MINUTE = 60;
const ONE_MINUTE_MS = 60_000;

/**
 * The yield simulator, for any signed-in user: one cycle of a pool with the
 * given value, utilization, loss rate, APR and term, as the contract's own
 * interest arithmetic gives it, with no service fee. Nothing is stored.
 */
export function simulatorRoutes(deps: { clock: Clock }): Hono<AppEnv> {
  return new Hono<AppEnv>().get(
    "/simulator",
    limitBody(),
    rateLimit({
      key: (c) => c.var.user.id,
      max: MAX_PER_MINUTE,
      windowMs: ONE_MINUTE_MS,
      clock: deps.clock,
    }),
    (c) => {
      const query = SimulatorQuery.safeParse(c.req.query());
      if (!query.success) throw new InvalidRequest();
      const { poolValue, ...rates } = query.data;
      const projection = projectPoolYield({
        poolValue: toUnits(poolValue),
        ...rates,
        serviceFeeBps: 0,
      });
      return c.json(
        SimulatorResult.parse({
          interestEarned: floorRupiah(projection.interestEarned),
          interestEarnedUnits: projection.interestEarned.toString(),
          lossWrittenDown: floorRupiah(projection.lossWrittenDown),
          lossWrittenDownUnits: projection.lossWrittenDown.toString(),
          netReturn: floorRupiah(projection.netReturn),
          netReturnUnits: projection.netReturn.toString(),
        }),
      );
    },
  );
}
