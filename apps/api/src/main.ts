import { createApp } from "./app";
import { systemClock } from "./clock";
import { type ApiConfig, loadConfig } from "./config";
import { logger } from "./logger";

function start(): void {
  let config: ApiConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: createApp({ config, clock: systemClock }).fetch,
  });
  logger.info("api_listening", { url: server.url.toString() });
}

start();
