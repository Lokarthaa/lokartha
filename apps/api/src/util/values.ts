/** `value` in lower case when it is a string, otherwise an empty string (for comparing addresses and hashes). */
export const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

/** Whether `value` is a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
