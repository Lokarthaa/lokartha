import { cachedPoolReader, type PoolReader } from "../chain/pool-reader";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { rateLimit } from "../http";
import { type Context, Router } from "../router";
import { publicPools } from "../services/pool-transparency";

/** Requests one address may make in a minute. */
export const PUBLIC_POOLS_PER_MINUTE = 30;
/** And all addresses together, per instance: a caller can claim any address where no proxy sets it. */
const ALL_PER_MINUTE = 600;
/** How long a pool's chain figures are served before the node is asked again. */
const CHAIN_CACHE_MS = 30_000;

/** The visitor's address as the host's proxy reports it. */
const addressOf = (c: Context): string =>
  c.req.header("x-real-ip") ??
  c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
  "unknown";

/** The pool dashboard's data. No login: it must hold nothing about any person. */
export const publicPoolRoutes = ({
  config,
  clock,
  reader,
}: {
  config: ApiConfig;
  clock: Clock;
  reader: PoolReader;
}): Router => {
  const cached = cachedPoolReader(reader, clock, CHAIN_CACHE_MS);
  return new Router().get(
    "/public/pools",
    rateLimit({
      key: addressOf,
      max: PUBLIC_POOLS_PER_MINUTE,
      windowMs: 60_000,
      clock,
    }),
    rateLimit({
      key: () => "all",
      max: ALL_PER_MINUTE,
      windowMs: 60_000,
      clock,
    }),
    async (c) =>
      c.json(await publicPools(c.var.db, config.chain, cached, clock.nowMs())),
  );
};
