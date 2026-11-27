const UNIQUE_VIOLATION = "23505";

/** The constraint name an error carries: `constraint` (PGlite) or `constraint_name` (postgres.js). */
function constraintOf(error: Error): string | undefined {
  const { constraint, constraint_name: name } = error as {
    constraint?: unknown;
    constraint_name?: unknown;
  };
  if (typeof constraint === "string") return constraint;
  return typeof name === "string" ? name : undefined;
}

/**
 * True when `error`, or any `cause` below it, is a Postgres unique violation.
 * With `constraints`, only a violation of one of those named constraints counts.
 */
export function isUniqueViolation(
  error: unknown,
  constraints?: readonly string[],
): boolean {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    if ((current as { code?: unknown }).code !== UNIQUE_VIOLATION) continue;
    if (constraints === undefined) return true;
    const name = constraintOf(current);
    if (name !== undefined && constraints.includes(name)) return true;
  }
  return false;
}
