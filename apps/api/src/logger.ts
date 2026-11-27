type LogFields = Record<string, string | number | boolean>;

/**
 * One JSON line per event. Callers pass identifiers and counts only: never a
 * request body, proof, payload or personal data.
 */
function line(level: string, event: string, fields: LogFields): string {
  return JSON.stringify({
    ...fields,
    level,
    event,
    at: new Date().toISOString(),
  });
}

export const logger = {
  info(event: string, fields: LogFields = {}): void {
    console.log(line("info", event, fields));
  },
  warn(event: string, fields: LogFields = {}): void {
    console.error(line("warn", event, fields));
  },
  error(event: string, fields: LogFields = {}): void {
    console.error(line("error", event, fields));
  },
};
