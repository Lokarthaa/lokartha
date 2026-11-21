/**
 * Rows of a `db.execute` result. PGlite returns `{ rows }`, postgres.js an
 * array; the shared `Db` type cannot express either, hence `unknown`.
 */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows: T[] }).rows;
}
