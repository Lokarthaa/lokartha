import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { createApp } from "../app";
import type { AppEnv } from "../auth/context";
import { PrivyAuthVerifier } from "../auth/verifier";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { users } from "../db/schema";
import { signTestToken, TEST_APP_ID, testVerificationKeyPem } from "./auth";
import { type TestDb, testDb } from "./db";

const key = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const address = "0x1111111111111111111111111111111111111111";

export const ADMIN_DID = "did:privy:test-admin";
/** 2026-11-21T00:00:00Z */
export const TEST_NOW_MS = Date.UTC(2026, 10, 21);

export const testConfig: ApiConfig = {
  port: 4000,
  host: "127.0.0.1",
  databaseUrl: "postgres://localhost/test",
  privyAppId: TEST_APP_ID,
  privyVerificationKey: testVerificationKeyPem,
  adminPrivyDids: [ADMIN_DID],
  nullifierKey: key(1),
  fingerprintKey: key(2),
  columnKey: key(3),
  devWitnesses: {
    bank: address,
    qris: address,
    payroll: address,
    ideb: address,
  },
  corsOrigins: [],
};

export interface TestApp {
  app: Hono<AppEnv>;
  db: Db;
  /** Empty every table. */
  reset(): Promise<void>;
  close(): Promise<void>;
  /** Send a request as `did` (a valid token), or without a token when `did` is null. */
  call(
    did: string | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response>;
  /** Id of the user for `did`, created on first sight like a real login. */
  userId(did: string): Promise<string>;
}

/** The app wired to a fresh test database and a test-key Privy verifier. */
export async function testApp(): Promise<TestApp> {
  const t: TestDb = await testDb();
  const app = createApp({
    config: testConfig,
    clock: fixedClock(TEST_NOW_MS),
    db: t.db,
    auth: new PrivyAuthVerifier(TEST_APP_ID, testVerificationKeyPem),
  });

  async function call(
    did: string | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (did) headers.Authorization = `Bearer ${await signTestToken(did)}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  return {
    app,
    db: t.db,
    reset: t.reset,
    close: t.close,
    call,
    async userId(did) {
      await call(did, "GET", "/me");
      const [row] = await t.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.privyDid, did));
      if (!row) throw new Error("user was not created");
      return row.id;
    },
  };
}

export interface SeededKoperasi {
  koperasiId: string;
  officerDid: string;
  managerDid: string;
  supervisorDid: string;
}

/** Create a koperasi through the admin route, with one signer per role. */
export async function seedKoperasi(
  t: TestApp,
  slug: string,
): Promise<SeededKoperasi> {
  const officerDid = `did:privy:${slug}-officer`;
  const managerDid = `did:privy:${slug}-manager`;
  const supervisorDid = `did:privy:${slug}-supervisor`;
  const response = await t.call(ADMIN_DID, "POST", "/koperasi", {
    name: `Koperasi ${slug}`,
    slug,
    signers: {
      officerUserIds: [await t.userId(officerDid)],
      managerUserIds: [await t.userId(managerDid)],
      supervisorUserIds: [await t.userId(supervisorDid)],
    },
  });
  if (response.status !== 201) throw new Error("koperasi seed failed");
  const { id } = (await response.json()) as { id: string };
  return { koperasiId: id, officerDid, managerDid, supervisorDid };
}
