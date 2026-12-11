import type { Ekyc } from "./adapters/ekyc";
import { requireAuth } from "./auth/middleware";
import type { AuthVerifier } from "./auth/verifier";
import { chainClients } from "./chain/clients";
import { type PoolReader, rpcPoolReader } from "./chain/pool-reader";
import type { Clock } from "./clock";
import type { ApiConfig } from "./config";
import type { Db } from "./db/client";
import { handleError } from "./http";
import { chainIdrx, type IdrxGateway } from "./integrations/idrx";
import type { RateSource } from "./integrations/rates";
import type { ReclaimGateway, ZkFetcher } from "./integrations/reclaim";
import { chainUsdc, type UsdcGateway } from "./integrations/usdc";
import { App } from "./router";
import { applicationRoutes } from "./routes/applications";
import { assessmentRoutes } from "./routes/assessment";
import { consentRoutes } from "./routes/consents";
import { creditReviewRoutes } from "./routes/credit-review";
import { cronRoutes } from "./routes/cron";
import { directLoanRoutes } from "./routes/direct-loans";
import { koperasiRoutes } from "./routes/koperasi";
import { kycRoutes } from "./routes/kyc";
import { lendingRoutes } from "./routes/lending";
import { matchingRoutes } from "./routes/matching";
import { meRoutes } from "./routes/me";
import { membershipRoutes } from "./routes/memberships";
import { poolChainRoutes } from "./routes/pool-chain";
import { proofRoutes } from "./routes/proofs";
import { publicPoolRoutes } from "./routes/public-pools";
import { relayerJobRoutes } from "./routes/relayer-jobs";
import { telegramRoutes, telegramWebhooks } from "./routes/telegram";
import { walletRoutes } from "./routes/wallet";
import { walletMoneyRoutes } from "./routes/wallet-money";
import { webhookRoutes } from "./routes/webhooks";
import {
  type DirectBookGateway,
  directBookGateway,
} from "./services/direct-chain";

export interface AppDeps {
  config: ApiConfig;
  clock: Clock;
  db: Db;
  /** Connection for the `lokartha_ics` login (`DATABASE_URL_ICS`); `db` is used when absent. */
  icsDb?: Db;
  auth: AuthVerifier;
  ekyc: Ekyc;
  /** USDC for swaps; the configured chain's when left out. */
  usdc?: UsdcGateway;
  /** MockIDRX for deposits from and pay-outs to a user's wallet; the configured chain's when left out. */
  idrx?: IdrxGateway;
  /** DirectLoanBook reads and receipts for wallet lenders; the configured chain's when left out. */
  directBook?: DirectBookGateway;
  /** Fetches pasted links through an attestor; the configured client when left out. */
  zkFetch?: ZkFetcher | null;
  /** One relayer pass for the scheduler; the real relayer when left out. */
  relay?: () => Promise<void>;
  /** The live USDC/IDR rate for the Senior Pool; CoinGecko when left out. */
  rate?: RateSource;
  /** Reclaim Builder; the SDK client when left out. */
  reclaim?: ReclaimGateway;
  /** Koperasi pool figures; read from the configured chain when left out. */
  poolReader?: PoolReader;
  /** Keeps work going after the answer (a slow pasted link); Vercel's waitUntil when left out. */
  background?: (task: Promise<unknown>) => void;
  /** How long a pasted link is waited for before it is read in the background. */
  sourceLinkWaitMs?: number;
}

export function createApp(deps: AppDeps): App {
  const app = new App();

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
  app.use(async (c, next) => {
    c.set("db", deps.db);
    await next();
  });
  // Third-party callbacks authenticate by signature, not by a user token.
  app.route(
    "/",
    webhookRoutes({
      config: deps.config,
      clock: deps.clock,
      ...(deps.reclaim ? { reclaim: deps.reclaim } : {}),
    }),
  );
  app.route("/", telegramWebhooks({ config: deps.config, clock: deps.clock }));
  app.route(
    "/",
    cronRoutes({
      config: deps.config,
      ...(deps.relay ? { relay: deps.relay } : {}),
    }),
  );
  // Open to anyone: organisations, addresses and totals only.
  app.route(
    "/",
    publicPoolRoutes({
      config: deps.config,
      clock: deps.clock,
      reader: deps.poolReader ?? rpcPoolReader(deps.config.chain),
    }),
  );
  app.use(requireAuth(deps));

  app.route("/", meRoutes({ clock: deps.clock }));
  app.route("/", telegramRoutes({ config: deps.config, clock: deps.clock }));
  app.route("/", walletRoutes(deps));
  app.route(
    "/",
    walletMoneyRoutes({
      clock: deps.clock,
      config: deps.config,
      usdc: deps.usdc ?? chainUsdc(deps.config.chain),
      idrx: deps.idrx ?? chainIdrx(deps.config.chain),
    }),
  );
  app.route(
    "/",
    koperasiRoutes({
      config: deps.config,
      client: chainClients(deps.config.chain).public,
    }),
  );
  app.route("/", membershipRoutes);
  app.route("/", consentRoutes);
  app.route("/", kycRoutes(deps));
  app.route("/", applicationRoutes(deps));
  app.route("/", proofRoutes(deps));
  app.route("/", assessmentRoutes(deps));
  app.route("/", creditReviewRoutes(deps));
  app.route("/", relayerJobRoutes);
  app.route(
    "/",
    poolChainRoutes({
      clock: deps.clock,
      config: deps.config,
      client: chainClients(deps.config.chain).public,
    }),
  );
  app.route(
    "/",
    lendingRoutes({ clock: deps.clock, config: deps.config, rate: deps.rate }),
  );
  app.route(
    "/",
    directLoanRoutes({
      clock: deps.clock,
      config: deps.config,
      zkFetch: deps.zkFetch,
      idrx: deps.idrx ?? chainIdrx(deps.config.chain),
      book:
        deps.directBook ??
        directBookGateway(chainClients(deps.config.chain).public),
      ...(deps.reclaim ? { reclaim: deps.reclaim } : {}),
      ...(deps.background ? { background: deps.background } : {}),
      ...(deps.sourceLinkWaitMs !== undefined
        ? { sourceLinkWaitMs: deps.sourceLinkWaitMs }
        : {}),
    }),
  );

  app.route(
    "/",
    matchingRoutes({
      clock: deps.clock,
      config: deps.config,
      idrx: deps.idrx ?? chainIdrx(deps.config.chain),
    }),
  );

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
  app.onError(handleError);

  return app;
}
