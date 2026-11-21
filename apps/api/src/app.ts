import { Hono } from "hono";
import type { Clock } from "./clock";
import type { ApiConfig } from "./config";
import { logger } from "./logger";

export interface AppDeps {
  config: ApiConfig;
  clock: Clock;
}

export function createApp(_deps: AppDeps): Hono {
  const app = new Hono({ strict: false });

  app.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'",
    );
  });

  app.get("/health", (c) => c.json({ ok: true }));

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
  app.onError((error, c) => {
    // Name only: messages can carry request data.
    logger.info("unhandled_error", { name: error.name });
    return c.json({ error: "INTERNAL" }, 500);
  });

  return app;
}
