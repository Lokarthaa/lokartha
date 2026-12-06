import { ChatCompletionsModel, jevConfigFromEnv } from "./client";
import { formatJevEval, labelOracleModel, runJevEval } from "./eval";

/**
 * `bun run --filter @lokartha/shared jev:eval`. Offline against the label-oracle fake unless
 * JEV_API_KEY (and JEV_MODEL) are set, in which case synthetic persona data goes to JEV_BASE_URL.
 */
const config = jevConfigFromEnv(process.env);
if (config === null) {
  console.log(
    "JEV_API_KEY not set: offline run against the label-oracle fake model.",
  );
  console.log(formatJevEval(await runJevEval(labelOracleModel)));
} else {
  console.log(
    `Real model ${config.model} at ${config.baseUrl} (synthetic data only).`,
  );
  const model = new ChatCompletionsModel(config);
  console.log(formatJevEval(await runJevEval(() => model)));
}
