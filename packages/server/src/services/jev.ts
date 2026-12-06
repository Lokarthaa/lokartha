import {
  ChatCompletionsModel,
  type JevConfig,
  JevExtractor,
} from "@lokartha/shared";

/** The AI extractor when JEV is configured, otherwise one that returns the rule result. */
export const jevExtractorOf = (config: { jev?: JevConfig | null }) =>
  new JevExtractor(config.jev ? new ChatCompletionsModel(config.jev) : null);
