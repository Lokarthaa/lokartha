import { createApp } from "./app";
import { loadConfig } from "./config";

function start(): void {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: createApp({ ...config, rollToToday: true }).fetch,
  });
  console.log(`demo-sources listening on ${server.url}`);
}

start();
