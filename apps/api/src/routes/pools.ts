import { PoolTransparency, PoolTransparencyQuery } from "@lokartha/shared";
import { Hono } from "hono";
import { getAddress, type PublicClient } from "viem";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { KOPERASI_ROLES } from "../db/schema";
import { InvalidRequest } from "../errors";
import { limitBody, rateLimit } from "../http";
import {
  parseBefore,
  readPoolTransparency,
} from "../services/pool-transparency";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

/**
 * The transparency dashboard of a pool, for the active members of its
 * koperasi, whatever their role (anyone else, an admin included, gets a 404;
 * 409 `POOL_NOT_READY` while it has no pool). It holds the chain's figures at
 * one block, the loans by a shortened reference, the newest events with their
 * transaction hashes (`?before=` pages older ones) and the last
 * reconciliation. No name, id, address or personal datum is in it.
 */
export function poolsRoutes(deps: {
  config: Pick<ApiConfig, "chain">;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const factory = getAddress(config.chain.deployments.factory);

  return new Hono<AppEnv>().get(
    "/pools/:koperasiId",
    limitBody(),
    rateLimit({
      key: (c) => c.var.user.id,
      max: MAX_PER_MINUTE,
      windowMs: ONE_MINUTE_MS,
      clock,
    }),
    async (c) => {
      const membership = await requireKoperasiRole(
        c,
        c.req.param("koperasiId"),
        KOPERASI_ROLES,
      );
      const query = PoolTransparencyQuery.safeParse(c.req.query());
      if (!query.success) throw new InvalidRequest();
      const { before } = query.data;
      return c.json(
        PoolTransparency.parse(
          await readPoolTransparency(
            { db: c.var.db, client, factory },
            membership.koperasiId,
            before === undefined ? undefined : parseBefore(before),
          ),
        ),
      );
    },
  );
}
