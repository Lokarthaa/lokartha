import { Hono } from "hono";
import { cors } from "hono/cors";
import type { PublicClient } from "viem";
import type { Ekyc } from "./adapters/ekyc";
import type { AppEnv } from "./auth/context";
import { requireAuth } from "./auth/middleware";
import type { AuthVerifier } from "./auth/verifier";
import { chainClients } from "./chain/clients";
import type { Clock } from "./clock";
import type { ApiConfig } from "./config";
import type { Db } from "./db/client";
import { handleError } from "./http";
import { adminRoutes } from "./routes/admin";
import { applicationRoutes } from "./routes/applications";
import { approvalRoutes } from "./routes/approvals";
import { assessmentRoutes } from "./routes/assessment";
import { changeRoutes } from "./routes/changes";
import { collectionRoutes } from "./routes/collections";
import { consentRoutes } from "./routes/consents";
import { creditReviewRoutes } from "./routes/credit-review";
import { decisionRoutes } from "./routes/decisions";
import { fiatRoutes } from "./routes/fiat";
import { fieldVisitRoutes } from "./routes/field-visits";
import { koperasiRoutes } from "./routes/koperasi";
import { kycRoutes } from "./routes/kyc";
import { loanRoutes } from "./routes/loans";
import { meRoutes } from "./routes/me";
import { membershipRoutes } from "./routes/memberships";
import { notificationRoutes } from "./routes/notifications";
import { pauseRoutes } from "./routes/pause";
import { poolRoutes } from "./routes/pool";
import { poolsRoutes } from "./routes/pools";
import { proofRoutes } from "./routes/proofs";
import { reconciliationRoutes } from "./routes/reconciliation";
import { recoveryRoutes } from "./routes/recovery";
import { relayerJobRoutes } from "./routes/relayer-jobs";
import { scenarioDisabledRoutes, scenarioRoutes } from "./routes/scenarios";
import { simDisabledRoutes, simRoutes } from "./routes/sim";
import { simulatorRoutes } from "./routes/simulator";
import { termsRoutes } from "./routes/terms";
import { walletRoutes } from "./routes/wallet";
import { withdrawalRoutes } from "./routes/withdrawals";
import type { SimClock } from "./services/sim-clock";

export interface AppDeps {
  config: ApiConfig;
  clock: Clock;
  /**
   * The same clock as `clock`, when it is the simulated one: it carries the
   * advance the admin routes need. Without it they answer `SIM_CLOCK_DISABLED`.
   */
  simClock?: SimClock;
  db: Db;
  /** Connection for the `lokartha_ics` login (`DATABASE_URL_ICS`); `db` is used when absent. */
  icsDb?: Db;
  auth: AuthVerifier;
  ekyc: Ekyc;
  /** Reads the chain; made from the config's chain when absent (tests stand one in). */
  client?: PublicClient;
}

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

  // The preflight must not need a token, so CORS sits before authentication.
  // With no configured origin the middleware is absent: no CORS headers at all.
  if (deps.config.corsOrigins.length > 0) {
    app.use(
      cors({
        origin: deps.config.corsOrigins,
        credentials: false,
        allowHeaders: ["Authorization", "Content-Type"],
        allowMethods: ["GET", "POST", "PATCH", "DELETE"],
      }),
    );
  }

  app.get("/health", (c) => c.json({ ok: true }));

  // Everything registered below needs a verified user.
  app.use(async (c, next) => {
    c.set("db", deps.db);
    await next();
  });
  app.use(requireAuth(deps));

  app.route("/", meRoutes);
  app.route("/", walletRoutes(deps));
  const publicClient = deps.client ?? chainClients(deps.config.chain).public;
  app.route(
    "/",
    koperasiRoutes({
      config: deps.config,
      clock: deps.clock,
      client: publicClient,
    }),
  );
  app.route("/", membershipRoutes(deps));
  app.route("/", consentRoutes);
  app.route("/", kycRoutes(deps));
  app.route("/", applicationRoutes({ ...deps, client: publicClient }));
  app.route("/", proofRoutes(deps));
  app.route("/", assessmentRoutes(deps));
  app.route("/", creditReviewRoutes(deps));
  app.route("/", fieldVisitRoutes(deps));
  app.route("/", relayerJobRoutes);
  app.route("/", approvalRoutes({ ...deps, client: publicClient }));
  app.route("/", decisionRoutes({ ...deps, client: publicClient }));
  app.route("/", termsRoutes({ ...deps, client: publicClient }));
  app.route("/", loanRoutes({ ...deps, client: publicClient }));
  app.route("/", fiatRoutes(deps));
  app.route("/", notificationRoutes(deps));
  app.route("/", collectionRoutes(deps));
  app.route("/", withdrawalRoutes({ ...deps, client: publicClient }));
  app.route("/", changeRoutes({ ...deps, client: publicClient }));
  app.route("/", recoveryRoutes({ ...deps, client: publicClient }));
  app.route("/", pauseRoutes({ ...deps, client: publicClient }));
  app.route("/", poolRoutes({ ...deps, client: publicClient }));
  app.route("/", poolsRoutes({ ...deps, client: publicClient }));
  app.route("/", adminRoutes({ ...deps, client: publicClient }));
  app.route("/", reconciliationRoutes({ ...deps, client: publicClient }));
  app.route("/", simulatorRoutes(deps));
  app.route(
    "/",
    deps.simClock
      ? scenarioRoutes({ ...deps, client: publicClient })
      : scenarioDisabledRoutes(),
  );
  app.route(
    "/",
    deps.simClock
      ? simRoutes({
          config: deps.config,
          clock: deps.simClock,
          client: publicClient,
        })
      : simDisabledRoutes(),
  );

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
  app.onError(handleError);

  return app;
}
