import { logger } from "../logger";

const MESSAGE_LIMIT = 300;

/** What a failure is about: the kind of record and its id. */
export interface FailureSubject {
  kind: "loan" | "withdrawal" | "change" | "recovery" | "koperasi";
  id: string;
}

/**
 * Logs the failure of one record with its error's name and a short message:
 * viem's `shortMessage`, else the first line (the rest of an RPC error names
 * the URL).
 */
export function logFailure(
  event: string,
  subject: FailureSubject,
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
    subjectKind: subject.kind,
    subjectId: subject.id,
    reason: cause instanceof Error ? cause.name : "unknown",
    message: text.slice(0, MESSAGE_LIMIT),
  });
}
