import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Hono } from "hono";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FixtureEkyc } from "../adapters/ekyc";
import { createApp } from "../app";
import type { AppEnv } from "../auth/context";
import { PrivyAuthVerifier } from "../auth/verifier";
import { type Clock, fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { koperasi, koperasiMembers, users } from "../db/schema";
import { createSimClock, type SimClock } from "../services/sim-clock";
import {
  signTestToken,
  TEST_APP_ID,
  TEST_NOW_MS,
  testVerificationKeyPem,
} from "./auth";
import type { TestChain } from "./chain";
import { type TestDb, testDb } from "./db";

const key = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const address = "0x1111111111111111111111111111111111111111";

export const ADMIN_DID = "did:privy:test-admin";

/** A chain reader for pools that are only addresses in the database: every pool reads as not paused. */
export const unpausedChain = {
  readContract: async (): Promise<boolean> => false,
} as unknown as PublicClient;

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
  reclaim: null,
  corsOrigins: [],
  allowUnsafeDbLogin: false,
  allowSimClock: false,
  // Inert: route tests that touch the chain override this with `testChain()`.
  chain: {
    rpcUrl: "http://127.0.0.1:1",
    chainId: 31337,
    keys: {
      relayer: `0x${"01".repeat(32)}`,
      attestor: `0x${"02".repeat(32)}`,
      scorer: `0x${"03".repeat(32)}`,
      bridge: `0x${"04".repeat(32)}`,
    },
    feeRecipient: address,
    deployments: {
      chainId: 31337,
      mockIdrx: address,
      attestationRegistry: address,
      factory: address,
      poolImplementation: address,
      governanceImplementation: address,
      roles: {
        deployer: address,
        relayer: address,
        attestor: address,
        scorer: address,
        bridge: address,
        roleAdmin: address,
      },
    },
  },
  relayerPollMs: 2000,
  sweepIntervalMs: 15_000,
  chainConfirmations: 1,
};

export interface TestApp {
  app: Hono<AppEnv>;
  /** Runs as the non-superuser `app_login`, like the app itself. */
  db: Db;
  /** The connecting superuser, for fixtures the app role may not write. */
  admin: Db;
  /** The app's clock: the frozen test time plus the simulated offset. */
  clock: SimClock;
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
  /** Like `call`, with a multipart form body. */
  callForm(
    did: string | null,
    method: string,
    path: string,
    form: FormData,
  ): Promise<Response>;
  /** Id of the user for `did`, created on first sight like a real login. */
  userId(did: string): Promise<string>;
}

/**
 * The app wired to a fresh test database and a test-key Privy verifier.
 * `overrides` replace fields of `testConfig`, for example `devWitnesses`.
 * The clock is frozen at `now` (a time, or a clock to follow), and the tokens
 * the helpers sign match it.
 * `icsDb`, when given, is the connection the ICS store uses.
 * `options.simClock: false` starts the app as it runs with the simulated clock
 * off (`ALLOW_SIM_CLOCK` unset): it is handed none. `options.client` stands in
 * for the chain reader, for tests whose pool addresses are not on any chain. `options.database` is the
 * database to run on, instead of the one `testDb()` picks.
 */
export async function testApp(
  overrides: Partial<ApiConfig> = {},
  now: number | Clock = TEST_NOW_MS,
  icsDb?: Db,
  options: {
    simClock?: boolean;
    client?: PublicClient;
    database?: TestDb;
  } = {},
): Promise<TestApp> {
  const t: TestDb = options.database ?? (await testDb());
  const frozen = typeof now === "number" ? fixedClock(now) : now;
  const clock = await createSimClock(t.db, frozen);
  const nowSeconds = (): number => Math.floor(frozen.nowMs() / 1000);
  const app = createApp({
    config: { ...testConfig, ...overrides },
    clock,
    ...(options.simClock === false ? {} : { simClock: clock }),
    ...(options.client ? { client: options.client } : {}),
    db: t.db,
    ...(icsDb ? { icsDb } : {}),
    // Tokens are signed at real test time, so the verifier ignores the offset.
    auth: new PrivyAuthVerifier(TEST_APP_ID, testVerificationKeyPem, frozen),
    ekyc: new FixtureEkyc(),
  });

  async function call(
    did: string | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (did)
      headers.Authorization = `Bearer ${await signTestToken(did, { nowS: nowSeconds() })}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function callForm(
    did: string | null,
    method: string,
    path: string,
    form: FormData,
  ): Promise<Response> {
    // No Content-Type: the runtime adds the multipart boundary itself.
    const headers: Record<string, string> = {};
    if (did)
      headers.Authorization = `Bearer ${await signTestToken(did, { nowS: nowSeconds() })}`;
    return app.request(path, { method, headers, body: form });
  }

  return {
    app,
    db: t.db,
    admin: t.admin,
    clock,
    async reset() {
      await t.reset();
      clock.resetForTests();
    },
    close: t.close,
    call,
    callForm,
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
  /** Further officers, when asked for. */
  extraOfficerDids: string[];
  managerDid: string;
  supervisorDid: string;
}

/** Create a koperasi through the admin route, with one signer per role. */
export async function seedKoperasi(
  t: TestApp,
  slug: string,
  extraOfficers = 0,
): Promise<SeededKoperasi> {
  const officerDid = `did:privy:${slug}-officer`;
  const managerDid = `did:privy:${slug}-manager`;
  const supervisorDid = `did:privy:${slug}-supervisor`;
  const extraOfficerDids = Array.from(
    { length: extraOfficers },
    (_, i) => `did:privy:${slug}-officer${i + 2}`,
  );
  const response = await t.call(ADMIN_DID, "POST", "/koperasi", {
    name: `Koperasi ${slug}`,
    slug,
    signers: {
      officerUserIds: [
        await t.userId(officerDid),
        ...(await Promise.all(extraOfficerDids.map((did) => t.userId(did)))),
      ],
      managerUserIds: [await t.userId(managerDid)],
      supervisorUserIds: [await t.userId(supervisorDid)],
    },
  });
  if (response.status !== 201) throw new Error("koperasi seed failed");
  const { id } = (await response.json()) as { id: string };
  return {
    koperasiId: id,
    officerDid,
    extraOfficerDids,
    managerDid,
    supervisorDid,
  };
}

/** Make `did` an active borrower of `koperasiId`: request, then manager approval. */
export async function seedBorrowerMember(
  t: TestApp,
  koperasiId: string,
  managerDid: string,
  did: string,
): Promise<void> {
  const requested = await t.call(did, "POST", "/memberships", {
    koperasiId,
    businessProfile: {
      businessName: "Warung Contoh",
      businessType: "grocery",
      address: "Jl. Uji No. 1",
    },
  });
  if (requested.status !== 201) throw new Error("membership seed failed");
  const { id } = (await requested.json()) as { id: string };
  const approved = await t.call(
    managerDid,
    "POST",
    `/memberships/${id}/approve`,
  );
  if (approved.status !== 200) throw new Error("membership approval failed");
}

/** Bind the wallet of `key` to `did`'s account through the challenge routes, signing like the frontend does. */
export async function bindTestWallet(
  t: TestApp,
  did: string,
  key: Hex,
): Promise<void> {
  const account = privateKeyToAccount(key);
  const challenge = await t.call(did, "POST", "/me/wallet/challenge");
  if (challenge.status !== 200) throw new Error("wallet challenge failed");
  const { message } = (await challenge.json()) as { message: string };
  const bound = await t.call(did, "POST", "/me/wallet", {
    address: account.address,
    signature: await account.signMessage({ message }),
  });
  if (bound.status !== 200) throw new Error("wallet binding failed");
}

const randomAddress = (): Address => getAddress(toHex(randomBytes(20)));

/**
 * Give a koperasi a pool, as `POST /koperasi/:id/pool` would leave it.
 * Without `chain` the addresses are made up, which is enough for any test
 * that never drains the relayer. With `chain`, `t` must run on that chain (its
 * config built from `chain`): the signers get wallets, and the pool is created
 * through the real routes by the chain's admin key. Signers that have a bound
 * wallet already keep it; the others get a fresh one.
 */
export async function seedPool(
  t: TestApp,
  koperasiId: string,
  chain?: TestChain,
): Promise<{ poolAddress: Address; governanceAddress: Address }> {
  if (!chain) {
    const pool = {
      poolAddress: randomAddress(),
      governanceAddress: randomAddress(),
    };
    await t.admin.update(koperasi).set(pool).where(eq(koperasi.id, koperasiId));
    return pool;
  }
  const signers = await t.db
    .select({ did: users.privyDid, wallet: users.walletAddress })
    .from(koperasiMembers)
    .innerJoin(users, eq(users.id, koperasiMembers.userId))
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        inArray(koperasiMembers.role, [
          "koperasi_officer",
          "koperasi_manager",
          "koperasi_supervisor",
        ]),
      ),
    );
  // A signer whose wallet the test bound already keeps it, so the test knows its key.
  for (const { did, wallet } of signers) {
    if (wallet === null) await bindTestWallet(t, did, generatePrivateKey());
  }
  const prepared = await t.call(
    ADMIN_DID,
    "GET",
    `/koperasi/${koperasiId}/pool/transaction`,
  );
  if (prepared.status !== 200) throw new Error("pool preparation failed");
  const tx = (await prepared.json()) as { to: Address; data: Hex };
  const wallet = createWalletClient({
    account: privateKeyToAccount(chain.keys.admin),
    chain: defineChain({
      id: chain.deployments.chainId,
      name: "test",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.rpcUrl] } },
    }),
    transport: http(chain.rpcUrl),
  });
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data });
  // Automine can answer before the receipt is readable: confirm only a mined transaction.
  await createPublicClient({
    transport: http(chain.rpcUrl),
  }).waitForTransactionReceipt({
    hash,
  });
  const confirmed = await t.call(
    ADMIN_DID,
    "POST",
    `/koperasi/${koperasiId}/pool`,
    { txHash: hash },
  );
  if (confirmed.status !== 200) {
    throw new Error(
      `pool confirmation failed: ${confirmed.status} ${await confirmed.text()}`,
    );
  }
  return (await confirmed.json()) as {
    poolAddress: Address;
    governanceAddress: Address;
  };
}
