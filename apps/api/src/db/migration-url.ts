export interface MigrationUrl {
  url: string;
  /** True when `DATABASE_URL_MIGRATE` was not set and the API url is used. */
  fellBack: boolean;
}

/**
 * The connection string migrations run with. Migrations need a role that owns
 * the tables, which the API login must never be, so `DATABASE_URL_MIGRATE` is
 * preferred; `DATABASE_URL` is the local-development fallback.
 */
export function migrationUrl(
  env: Record<string, string | undefined>,
): MigrationUrl | undefined {
  const dedicated = env.DATABASE_URL_MIGRATE?.trim();
  if (dedicated) return { url: dedicated, fellBack: false };
  const fallback = env.DATABASE_URL?.trim();
  return fallback ? { url: fallback, fellBack: true } : undefined;
}
