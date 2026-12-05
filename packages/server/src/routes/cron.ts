import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody } from "../http";
import { sameToken } from "../integrations/reclaim";
import { type Middleware, Router } from "../router";

/** What one scheduled relayer run may spend, under the function's time limit. */
export const RELAY_BUDGET_MS = 240_000;

const bearer = (header: string | undefined): string | undefined =>
  header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;

/**
 * Scheduled work on hosts without a long-lived worker. A scheduler calls it
 * with `Authorization: Bearer <CRON_SECRET>`; anyone else gets a 404.
 */
export const cronRoutes = ({
  config,
  // Loaded on use: the relayer boots the runtime, which builds this app.
  relay = async () =>
    (await import("../relayer/once")).relayOnce(RELAY_BUDGET_MS),
}: {
  config: ApiConfig;
  relay?: () => Promise<void>;
}): Router => {
  const run: Middleware = async (c) => {
    const secret = config.integrations.cronSecret;
    if (!secret || !sameToken(secret, bearer(c.req.header("authorization")))) {
      throw new NotFound();
    }
    await relay();
    return c.json({ ok: true });
  };
  return new Router()
    .get("/cron/relayer", limitBody(), run)
    .post("/cron/relayer", limitBody(), run);
};
