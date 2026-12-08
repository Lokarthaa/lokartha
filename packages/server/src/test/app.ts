import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  type Hex,
  http,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FixtureEkyc } from "../adapters/ekyc";
import { type AppDeps, createApp } from "../app";
import { PrivyAuthVerifier } from "../auth/verifier";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { koperasi, koperasiMembers, users } from "../db/schema";
import { NO_INTEGRATIONS } from "../integrations/config";
import type { App } from "../router";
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

export const testConfig: ApiConfig = {
  databaseUrl: "postgres://localhost/test",
  privyAppId: TEST_APP_ID,
  privyVerificationKey: testVerificationKeyPem,
  adminPrivyDids: [ADMIN_DID],
  nullifierKey: key(1),
  fingerprintKey: key(2),
  columnKey: key(3),
  reclaim: null,
  devWitnesses: {
    bank: address,
    qris: address,
    payroll: address,
    ideb: address,
  },
  allowUnsafeDbLogin: false,
  demoTools: true,
  demoIncome: true,
  directOnchain: false,
  poolOnchain: false,
  integrations: NO_INTEGRATIONS,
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
      directLoanBook: address,
      creditSft: address,
      invoiceBook: address,
      feeRecipient: address,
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
};

export interface TestApp {
  app: App;
  /** Runs as the non-superuser `app_login`, like the app itself. */
  db: Db;
  /** The connecting superuser, for fixtures the app role may not write. */
  admin: Db;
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
  /** Waits for work the app left running after its answer (a slow pasted link). */
  settle(): Promise<void>;
}

/**
 * The app wired to a fresh test database and a test-key Privy verifier.
 * `overrides` replace fields of `testConfig`, for example `devWitnesses`.
 * The clock is frozen at `nowMs`, and the tokens the helpers sign match it.
 * `icsDb`, when given, is the connection the ICS store uses.
 */
export async function testApp(
  overrides: Partial<ApiConfig> = {},
  nowMs: number = TEST_NOW_MS,
  icsDb?: Db,
  deps: Partial<
    Pick<
      AppDeps,
      | "usdc"
      | "idrx"
      | "directBook"
      | "zkFetch"
      | "relay"
      | "reclaim"
      | "poolReader"
      | "rate"
      | "sourceLinkWaitMs"
    >
  > = {},
): Promise<TestApp> {
  const t: TestDb = await testDb();
  const clock = fixedClock(nowMs);
  const running: Promise<unknown>[] = [];
  const nowS = Math.floor(nowMs / 1000);
  const app = createApp({
    config: { ...testConfig, ...overrides },
    clock,
    db: t.db,
    ...(icsDb ? { icsDb } : {}),
    auth: new PrivyAuthVerifier(TEST_APP_ID, testVerificationKeyPem, clock),
    ekyc: new FixtureEkyc(),
    // The fixed rate the tests count in, so none of them reaches CoinGecko.
    rate: async () => ({
      idrPerUsdc: 16_000,
      updatedAt: new Date(nowMs).toISOString(),
    }),
    background: (task) => {
      running.push(task.catch(() => {}));
    },
    ...deps,
  });

  async function call(
    did: string | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (did)
      headers.Authorization = `Bearer ${await signTestToken(did, { nowS })}`;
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
      headers.Authorization = `Bearer ${await signTestToken(did, { nowS })}`;
    return app.request(path, { method, headers, body: form });
  }

  return {
    app,
    db: t.db,
    admin: t.admin,
    reset: t.reset,
    close: t.close,
    call,
    callForm,
    async settle() {
      while (running.length > 0) await running.shift();
    },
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
 * through the real routes by the chain's admin key.
 */
export async function seedPool(
  t: TestApp,
  koperasiId: string,
  chain?: TestChain,
): Promise<{
  poolAddress: Address;
  governanceAddress: Address;
  /** With `chain`: each signer's wallet key, by DID. */
  signerKeys?: Record<string, Hex>;
}> {
  if (!chain) {
    const pool = {
      poolAddress: randomAddress(),
      governanceAddress: randomAddress(),
    };
    await t.admin.update(koperasi).set(pool).where(eq(koperasi.id, koperasiId));
    return pool;
  }
  const signers = await t.db
    .select({ did: users.privyDid })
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
  const signerKeys: Record<string, Hex> = {};
  for (const { did } of signers) {
    const walletKey = generatePrivateKey();
    signerKeys[did] = walletKey;
    await bindTestWallet(t, did, walletKey);
  }
  const prepared = await t.call(
    ADMIN_DID,
    "GET",
    `/koperasi/${koperasiId}/pool/transaction`,
  );
  if (prepared.status !== 200) throw new Error("pool preparation failed");
  const tx = (await prepared.json()) as { to: Address; data: Hex };
  const testChain = defineChain({
    id: chain.deployments.chainId,
    name: "test",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [chain.rpcUrl] } },
  });
  const wallet = createWalletClient({
    account: privateKeyToAccount(chain.keys.admin),
    chain: testChain,
    transport: http(chain.rpcUrl),
  });
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data });
  // The node answers the send before the block is mined, even with automine.
  await createPublicClient({
    chain: testChain,
    transport: http(chain.rpcUrl),
    pollingInterval: 50,
  }).waitForTransactionReceipt({ hash });
  const confirmed = await t.call(
    ADMIN_DID,
    "POST",
    `/koperasi/${koperasiId}/pool`,
    { txHash: hash },
  );
  if (confirmed.status !== 200) throw new Error("pool confirmation failed");
  const pool = (await confirmed.json()) as {
    poolAddress: Address;
    governanceAddress: Address;
  };
  return { ...pool, signerKeys };
}
