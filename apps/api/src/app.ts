import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "./auth/context";
import { requireAuth } from "./auth/middleware";
import type { AuthVerifier } from "./auth/verifier";
import type { Clock } from "./clock";
import type { ApiConfig } from "./config";
import type { Db } from "./db/client";
import { handleError } from "./http";
import { koperasiRoutes } from "./routes/koperasi";
import { meRoutes } from "./routes/me";
import { membershipRoutes } from "./routes/memberships";

export interface AppDeps {
  config: ApiConfig;
  clock: Clock;
  db: Db;
  auth: AuthVerifier;
}

/** Default request body limit; routes that take uploads or proofs raise it. */
export const DEFAULT_BODY_LIMIT_BYTES = 64 * 1024;

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>({ strict: false });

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

  // Everything registered below needs a verified user.
  app.use(
    bodyLimit({
      maxSize: DEFAULT_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ error: "PAYLOAD_TOO_LARGE" }, 413),
    }),
  );
  app.use(async (c, next) => {
    c.set("db", deps.db);
    await next();
  });
  app.use(requireAuth(deps));

  app.route("/", meRoutes);
  app.route("/", koperasiRoutes);
  app.route("/", membershipRoutes);

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
  app.onError(handleError);

  return app;
}
