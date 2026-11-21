const UNIQUE_VIOLATION = "23505";

/** True when `error`, or any `cause` below it, is a Postgres unique violation. */
export function isUniqueViolation(error: unknown): boolean {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    if ((current as { code?: unknown }).code === UNIQUE_VIOLATION) return true;
  }
  return false;
}
