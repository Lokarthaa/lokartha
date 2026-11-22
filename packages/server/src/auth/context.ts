import type { Db } from "../db/client";

export interface AuthUser {
  id: string;
  privyDid: string;
  /** From `ADMIN_PRIVY_DIDS` at request time; never stored as authority. */
  isAdmin: boolean;
}

/** Hono environment shared by every route and guard. */
export interface AppEnv {
  Variables: {
    db: Db;
    user: AuthUser;
  };
}
