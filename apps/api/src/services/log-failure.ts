import { logger } from "../logger";

const MESSAGE_LIMIT = 300;

/**
 * Logs a loan's failure with its error's name and a short message: viem's
 * `shortMessage`, else the first line (the rest of an RPC error names the URL).
 */
export function logFailure(
  event: string,
  applicationId: string,
  cause: unknown,
  level: "warn" | "error" = "warn",
): void {
  const short = (cause as { shortMessage?: unknown } | null)?.shortMessage;
  const text =
    typeof short === "string"
      ? short
      : cause instanceof Error
        ? (cause.message.split("\n")[0] ?? "")
        : "";
  logger[level](event, {
    applicationId,
    reason: cause instanceof Error ? cause.name : "unknown",
    message: text.slice(0, MESSAGE_LIMIT),
  });
}
