type LogFields = Record<string, string | number | boolean>;

/**
 * One JSON line per event. Callers pass identifiers and counts only: never a
 * request body, proof, payload or personal data.
 */
export const logger = {
  info(event: string, fields: LogFields = {}): void {
    console.log(
      JSON.stringify({
        level: "info",
        event,
        ...fields,
        at: new Date().toISOString(),
      }),
    );
  },
};
