import {
  type JevConfig,
  jevConfigFromEnv,
  type ReclaimVerifierConfig,
} from "@lokartha/shared";
import { type Address, type Hex, isAddress } from "viem";
import { z } from "zod";
import { type ChainConfig, SENDERS } from "./chain/config";
import { readDeployments } from "./chain/deployments";
import { isAnvilDevKey, LOCAL_CHAIN_ID } from "./chain/dev-keys";
import {
  type IntegrationsConfig,
  loadIntegrations,
} from "./integrations/config";

export type WitnessKind = "bank" | "qris" | "payroll" | "ideb";

/** What the API needs to verify real Reclaim proofs. */
export interface ReclaimConfig {
  /** Attestor addresses whose signatures are trusted, for bank and QRIS proofs. */
  attestors: Address[];
  /** The https origin of the demo sources; pasted links must point here. */
  origin: string;
  /** Provider-based proofs: the provider hashes accepted per source. May be empty. */
  providers: ReclaimVerifierConfig["providers"];
}

export interface ApiConfig {
  databaseUrl: string;
  /** Connection for the restricted `lokartha_ics` role, when it differs from `databaseUrl`. */
  databaseUrlIcs?: string;
  privyAppId: string;
  /** PEM of the Privy verification key; absent means Privy's published key set. */
  privyVerificationKey?: string;
  /** Privy DIDs granted admin access. */
  adminPrivyDids: string[];
  /** HMAC-SHA256 key (32 bytes) deriving proof nullifiers. */
  nullifierKey: Uint8Array;
  /** HMAC-SHA256 key (32 bytes) deriving account fingerprints. */
  fingerprintKey: Uint8Array;
  /** AES-256-GCM key (32 bytes) for column encryption. */
  columnKey: Uint8Array;
  /** Witness addresses whose dev proofs are accepted, per source; a missing one rejects demo proofs. */
  devWitnesses: Record<WitnessKind, Address | undefined>;
  /** Real Reclaim proofs; null when they are not configured, and then every one is refused. */
  reclaim: ReclaimConfig | null;
  /** Local development only: start even when the database login is a superuser or can edit `audit_log`. */
  allowUnsafeDbLogin: boolean;
  /** Demo-only endpoints (moving a loan schedule back in time). Never in production. */
  demoTools: boolean;
  /**
   * Borrowers prove income with the sample sources (apps/demo-sources) because no real bank or
   * QRIS provider is set up yet. On when demoTools is on; can be on alone for real users.
   */
  demoIncome: boolean;
  /**
   * Mirror level 1 loans onto DirectLoanBook through the relayer outbox
   * (docs/ONCHAIN.md). Off by default: nothing is queued and nothing changes.
   */
  directOnchain: boolean;
  /**
   * The saldo is the IDRX in each user's Lokartha wallet (`users.saldo_address`),
   * not the wallet_entries ledger. Off until the cutover mints the old balances.
   */
  saldoOnchain?: boolean;
  /**
   * When the saldo moved on chain (SALDO_ONCHAIN_SINCE): the cutover mints
   * each balance as it stood then; ledger credits after it are sent on chain
   * one by one. Required with SALDO_ONCHAIN.
   */
  saldoOnchainSince?: Date | null;
  /** The AI feature extractor (JEV); absent or null means rules only. */
  jev?: JevConfig | null;
  /** The Envio indexer's GraphQL endpoint (apps/indexer); absent hides the public record. */
  envioUrl?: string | null;
  /**
   * Copy the koperasi loan cycle onto KoperasiPool through the relayer outbox,
   * with the signers' own wallet signatures (services/pool-chain.ts). Off by
   * default: nothing is queued and nothing changes.
   */
  poolOnchain: boolean;
  integrations: IntegrationsConfig;
  chain: ChainConfig;
  /** How often the relayer looks for queued jobs, in milliseconds. */
  relayerPollMs: number;
}

export const DEFAULT_RELAYER_POLL_MS = 2000;
const KEY_BYTES = 32;

const REQUIRED_VARIABLES = [
  "DATABASE_URL",
  "PRIVY_APP_ID",
  "NULLIFIER_HMAC_KEY",
  "ACCOUNT_FINGERPRINT_HMAC_KEY",
  "COLUMN_ENCRYPTION_KEY",
  "CHAIN_RPC_URL",
  "CHAIN_ID",
  "DEPLOYMENTS_FILE",
  "FEE_RECIPIENT_ADDRESS",
  "RELAYER_PRIVATE_KEY",
  "ATTESTOR_PRIVATE_KEY",
  "SCORER_PRIVATE_KEY",
  "BRIDGE_PRIVATE_KEY",
] as const;

/** The demo sources' paths a Reclaim proof must have fetched. */
const RECLAIM_URL_PATHS = {
  bank: "/bank/api/statement",
  qris: "/qris/api/settlements",
  payroll: "/hr/api/slips",
  ideb: "/ideb/api/report",
} as const;

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

function decodeKey(value: string): Uint8Array | undefined {
  if (HEX_KEY.test(value)) {
    return new Uint8Array(Buffer.from(value, "hex"));
  }
  if (BASE64_KEY.test(value)) {
    const bytes = new Uint8Array(Buffer.from(value, "base64"));
    return bytes.length === KEY_BYTES ? bytes : undefined;
  }
  return undefined;
}

const KeyBytes = z.string().transform((value, ctx) => {
  const bytes = decodeKey(value);
  if (!bytes) {
    ctx.addIssue({
      code: "custom",
      message: `must be ${KEY_BYTES} bytes as 64 hex characters or 44-character base64`,
    });
    return z.NEVER;
  }
  return bytes;
});

const WitnessAddress = z.custom<Address>(
  (value) => typeof value === "string" && isAddress(value),
  { message: "must be a valid EVM address" },
);

const PrivateKey = z.custom<Hex>(
  (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value),
  { message: "must be a 0x-prefixed 32-byte hex private key" },
);

const List = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  );

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;

/** A comma-separated list whose every item must pass `isValid`; an unset variable stays undefined. */
const listOf = <T extends string>(
  isValid: (item: string) => item is T,
  message: string,
) =>
  z
    .string()
    .transform((value, ctx) => {
      const items = value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
      if (!items.every(isValid)) {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      }
      return items;
    })
    .optional();

const isEvmAddress = (item: string): item is Address => isAddress(item);
const isHash = (item: string): item is Hex => HEX_32_BYTES.test(item);

/** An https origin with no path, query or credentials; trailing slash allowed. */
const HttpsOrigin = z
  .string()
  .transform((value, ctx) => {
    const origin = parseOrigin(value);
    if (origin === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "must be an https origin without a path, like https://host",
      });
      return z.NEVER;
    }
    return origin;
  })
  .optional();

function parseOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    const plain =
      url.protocol === "https:" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === "";
    return plain ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_ICS: z.string().min(1).optional(),
  PRIVY_APP_ID: z.string().min(1),
  PRIVY_VERIFICATION_KEY: z.string().min(1).optional(),
  ADMIN_PRIVY_DIDS: List,
  NULLIFIER_HMAC_KEY: KeyBytes,
  ACCOUNT_FINGERPRINT_HMAC_KEY: KeyBytes,
  COLUMN_ENCRYPTION_KEY: KeyBytes,
  DEV_WITNESS_BANK_ADDRESS: WitnessAddress.optional(),
  DEV_WITNESS_QRIS_ADDRESS: WitnessAddress.optional(),
  DEV_WITNESS_HR_ADDRESS: WitnessAddress.optional(),
  DEV_WITNESS_IDEB_ADDRESS: WitnessAddress.optional(),
  RECLAIM_ATTESTORS: listOf(
    isEvmAddress,
    "must be comma-separated valid EVM addresses",
  ),
  RECLAIM_SOURCES_ORIGIN: HttpsOrigin,
  RECLAIM_PROVIDER_HASHES_BANK: listOf(
    isHash,
    "must be comma-separated 0x-prefixed 32-byte hex hashes",
  ),
  RECLAIM_PROVIDER_HASHES_QRIS: listOf(
    isHash,
    "must be comma-separated 0x-prefixed 32-byte hex hashes",
  ),
  ALLOW_UNSAFE_DB_LOGIN: z.string().optional(),
  LENDING_DEMO_TOOLS: z.string().optional(),
  DEMO_INCOME_SOURCES: z.string().optional(),
  DIRECT_ONCHAIN: z.string().optional(),
  SALDO_ONCHAIN: z.string().optional(),
  SALDO_ONCHAIN_SINCE: z.iso.datetime({ offset: true }).optional(),
  ENVIO_GRAPHQL_URL: z.url({ message: "must be a URL" }).optional(),
  POOL_ONCHAIN: z.string().optional(),
  CHAIN_RPC_URL: z.url({ message: "must be a URL" }),
  CHAIN_ID: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" }),
  DEPLOYMENTS_FILE: z.string().min(1),
  FEE_RECIPIENT_ADDRESS: WitnessAddress,
  USDC_SWAP_ADDRESS: WitnessAddress.optional(),
  RELAYER_PRIVATE_KEY: PrivateKey,
  ATTESTOR_PRIVATE_KEY: PrivateKey,
  SCORER_PRIVATE_KEY: PrivateKey,
  BRIDGE_PRIVATE_KEY: PrivateKey,
  RELAYER_POLL_MS: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" }),
});

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** The path of each source's data on the demo sources. */
export const RECLAIM_SOURCE_PATHS = RECLAIM_URL_PATHS;

/**
 * The Reclaim block, or null when none of its variables is set. The attestors and the origin
 * are required together; the provider hashes are optional and only enable provider-based proofs.
 */
function reclaimConfig(
  values: z.infer<typeof EnvSchema>,
): ReclaimConfig | null {
  const attestors = values.RECLAIM_ATTESTORS;
  const origin = values.RECLAIM_SOURCES_ORIGIN;
  const hashes = {
    bank: values.RECLAIM_PROVIDER_HASHES_BANK,
    qris: values.RECLAIM_PROVIDER_HASHES_QRIS,
  };
  const anyHashes = Object.values(hashes).some((list) => list !== undefined);
  if (attestors === undefined && origin === undefined && !anyHashes) {
    return null;
  }
  const missing = [
    attestors === undefined ? "RECLAIM_ATTESTORS" : undefined,
    origin === undefined ? "RECLAIM_SOURCES_ORIGIN" : undefined,
  ].filter((name) => name !== undefined);
  if (missing.length > 0 || attestors === undefined || origin === undefined) {
    throw new Error(
      `Invalid environment variables: Reclaim is partly configured, also set ${missing.join(", ")}`,
    );
  }
  const providers: ReclaimConfig["providers"] = {};
  if (hashes.bank) {
    providers.bank = {
      providerHashes: hashes.bank,
      url: `${origin}${RECLAIM_URL_PATHS.bank}`,
    };
  }
  if (hashes.qris) {
    providers.qris = {
      providerHashes: hashes.qris,
      url: `${origin}${RECLAIM_URL_PATHS.qris}`,
    };
  }
  return { attestors, origin, providers };
}

function allDistinct(keys: Uint8Array[]): boolean {
  const seen = new Set(keys.map((key) => Buffer.from(key).toString("hex")));
  return seen.size === keys.length;
}

/**
 * Reads and validates the process environment. Throws one error that names
 * every missing or invalid variable (never its value), so a deploy fails fast
 * and clearly.
 */
export function loadConfig(env: Record<string, string | undefined>): ApiConfig {
  const missing: string[] = REQUIRED_VARIABLES.filter(
    (name) => !present(env[name]),
  );

  const parsed = EnvSchema.safeParse({
    DATABASE_URL: present(env.DATABASE_URL),
    DATABASE_URL_ICS: present(env.DATABASE_URL_ICS),
    PRIVY_APP_ID: present(env.PRIVY_APP_ID),
    PRIVY_VERIFICATION_KEY: present(env.PRIVY_VERIFICATION_KEY)?.replaceAll(
      "\\n",
      "\n",
    ),
    ADMIN_PRIVY_DIDS: env.ADMIN_PRIVY_DIDS,
    NULLIFIER_HMAC_KEY: present(env.NULLIFIER_HMAC_KEY),
    ACCOUNT_FINGERPRINT_HMAC_KEY: present(env.ACCOUNT_FINGERPRINT_HMAC_KEY),
    COLUMN_ENCRYPTION_KEY: present(env.COLUMN_ENCRYPTION_KEY),
    DEV_WITNESS_BANK_ADDRESS: present(env.DEV_WITNESS_BANK_ADDRESS),
    DEV_WITNESS_QRIS_ADDRESS: present(env.DEV_WITNESS_QRIS_ADDRESS),
    DEV_WITNESS_HR_ADDRESS: present(env.DEV_WITNESS_HR_ADDRESS),
    DEV_WITNESS_IDEB_ADDRESS: present(env.DEV_WITNESS_IDEB_ADDRESS),
    RECLAIM_ATTESTORS: present(env.RECLAIM_ATTESTORS),
    RECLAIM_SOURCES_ORIGIN: present(env.RECLAIM_SOURCES_ORIGIN),
    RECLAIM_PROVIDER_HASHES_BANK: present(env.RECLAIM_PROVIDER_HASHES_BANK),
    RECLAIM_PROVIDER_HASHES_QRIS: present(env.RECLAIM_PROVIDER_HASHES_QRIS),
    ALLOW_UNSAFE_DB_LOGIN: present(env.ALLOW_UNSAFE_DB_LOGIN),
    LENDING_DEMO_TOOLS: present(env.LENDING_DEMO_TOOLS),
    DEMO_INCOME_SOURCES: present(env.DEMO_INCOME_SOURCES),
    DIRECT_ONCHAIN: present(env.DIRECT_ONCHAIN),
    SALDO_ONCHAIN: present(env.SALDO_ONCHAIN),
    SALDO_ONCHAIN_SINCE: present(env.SALDO_ONCHAIN_SINCE),
    POOL_ONCHAIN: present(env.POOL_ONCHAIN),
    CHAIN_RPC_URL: present(env.CHAIN_RPC_URL),
    CHAIN_ID: present(env.CHAIN_ID),
    DEPLOYMENTS_FILE: present(env.DEPLOYMENTS_FILE),
    FEE_RECIPIENT_ADDRESS: present(env.FEE_RECIPIENT_ADDRESS),
    USDC_SWAP_ADDRESS: present(env.USDC_SWAP_ADDRESS),
    RELAYER_PRIVATE_KEY: present(env.RELAYER_PRIVATE_KEY),
    ATTESTOR_PRIVATE_KEY: present(env.ATTESTOR_PRIVATE_KEY),
    SCORER_PRIVATE_KEY: present(env.SCORER_PRIVATE_KEY),
    BRIDGE_PRIVATE_KEY: present(env.BRIDGE_PRIVATE_KEY),
    RELAYER_POLL_MS: present(env.RELAYER_POLL_MS) ?? DEFAULT_RELAYER_POLL_MS,
  });
  const invalid = parsed.success
    ? []
    : parsed.error.issues
        .filter((issue) => !missing.includes(String(issue.path[0])))
        .map((issue) => `${String(issue.path[0])}: ${issue.message}`);
  if (missing.length > 0 || invalid.length > 0) {
    const parts = [
      missing.length > 0
        ? `Missing required environment variables: ${missing.join(", ")}`
        : undefined,
      invalid.length > 0
        ? `Invalid environment variables: ${invalid.join("; ")}`
        : undefined,
    ];
    throw new Error(parts.filter(Boolean).join(". "));
  }
  if (!parsed.success) {
    throw new Error("Invalid environment variables");
  }
  const values = parsed.data;

  const keys = [
    values.NULLIFIER_HMAC_KEY,
    values.ACCOUNT_FINGERPRINT_HMAC_KEY,
    values.COLUMN_ENCRYPTION_KEY,
  ];
  if (values.SALDO_ONCHAIN === "true") {
    // The saldo on chain moves loans through the books and wallets.
    if (values.DIRECT_ONCHAIN !== "true" || !values.SALDO_ONCHAIN_SINCE) {
      throw new Error(
        "SALDO_ONCHAIN needs DIRECT_ONCHAIN=true and SALDO_ONCHAIN_SINCE",
      );
    }
  }
  if (!allDistinct(keys)) {
    throw new Error(
      "Invalid environment variables: keys must be distinct (NULLIFIER_HMAC_KEY, ACCOUNT_FINGERPRINT_HMAC_KEY, COLUMN_ENCRYPTION_KEY)",
    );
  }

  const roleKeys = {
    relayer: values.RELAYER_PRIVATE_KEY,
    attestor: values.ATTESTOR_PRIVATE_KEY,
    scorer: values.SCORER_PRIVATE_KEY,
    bridge: values.BRIDGE_PRIVATE_KEY,
  };
  const distinctRoleKeys = new Set(
    SENDERS.map((sender) => roleKeys[sender].toLowerCase()),
  );
  if (distinctRoleKeys.size !== SENDERS.length) {
    throw new Error(
      "Invalid environment variables: role keys must be distinct (RELAYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY, SCORER_PRIVATE_KEY, BRIDGE_PRIVATE_KEY)",
    );
  }
  if (values.CHAIN_ID !== LOCAL_CHAIN_ID) {
    const known = SENDERS.filter((sender) => isAnvilDevKey(roleKeys[sender]));
    if (known.length > 0) {
      const names = known.map(
        (sender) => `${sender.toUpperCase()}_PRIVATE_KEY`,
      );
      throw new Error(
        `Invalid environment variables: ${names.join(", ")} is a well-known anvil key, which is only allowed on chain ${LOCAL_CHAIN_ID}`,
      );
    }
  }
  let deployments: ChainConfig["deployments"];
  try {
    deployments = readDeployments(values.DEPLOYMENTS_FILE);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid environment variables: DEPLOYMENTS_FILE: ${reason}`,
    );
  }
  if (deployments.chainId !== values.CHAIN_ID) {
    throw new Error(
      `Invalid environment variables: CHAIN_ID ${values.CHAIN_ID} does not match the deployments file (chain ${deployments.chainId})`,
    );
  }

  return {
    databaseUrl: values.DATABASE_URL,
    databaseUrlIcs: values.DATABASE_URL_ICS,
    privyAppId: values.PRIVY_APP_ID,
    privyVerificationKey: values.PRIVY_VERIFICATION_KEY,
    adminPrivyDids: values.ADMIN_PRIVY_DIDS,
    nullifierKey: values.NULLIFIER_HMAC_KEY,
    fingerprintKey: values.ACCOUNT_FINGERPRINT_HMAC_KEY,
    columnKey: values.COLUMN_ENCRYPTION_KEY,
    devWitnesses: {
      bank: values.DEV_WITNESS_BANK_ADDRESS,
      qris: values.DEV_WITNESS_QRIS_ADDRESS,
      payroll: values.DEV_WITNESS_HR_ADDRESS,
      ideb: values.DEV_WITNESS_IDEB_ADDRESS,
    },
    reclaim: reclaimConfig(values),
    allowUnsafeDbLogin: values.ALLOW_UNSAFE_DB_LOGIN === "true",
    demoTools: values.LENDING_DEMO_TOOLS === "true",
    demoIncome:
      values.LENDING_DEMO_TOOLS === "true" ||
      values.DEMO_INCOME_SOURCES === "true",
    directOnchain: values.DIRECT_ONCHAIN === "true",
    saldoOnchain: values.SALDO_ONCHAIN === "true",
    saldoOnchainSince: values.SALDO_ONCHAIN_SINCE
      ? new Date(values.SALDO_ONCHAIN_SINCE)
      : null,
    jev: jevConfigFromEnv(env),
    envioUrl: values.ENVIO_GRAPHQL_URL ?? null,
    poolOnchain: values.POOL_ONCHAIN === "true",
    chain: {
      rpcUrl: values.CHAIN_RPC_URL,
      chainId: values.CHAIN_ID,
      keys: roleKeys,
      feeRecipient: values.FEE_RECIPIENT_ADDRESS,
      deployments,
      ...(values.USDC_SWAP_ADDRESS
        ? { usdcSwap: values.USDC_SWAP_ADDRESS }
        : {}),
    },
    relayerPollMs: values.RELAYER_POLL_MS,
    integrations: loadIntegrations(env),
  };
}
