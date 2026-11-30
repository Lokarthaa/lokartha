import type { ReclaimVerifierConfig } from "@lokartha/shared";
import { type Address, type Hex, isAddress } from "viem";
import { z } from "zod";
import { type ChainConfig, SENDERS } from "./chain/config";
import { readDeployments } from "./chain/deployments";
import { isAnvilDevKey, LOCAL_CHAIN_ID } from "./chain/dev-keys";

export type WitnessKind = "bank" | "qris" | "payroll" | "ideb";

/** What the API needs to verify real Reclaim proofs. */
export interface ReclaimConfig {
  /** Attestor addresses whose signatures are trusted, for bank and QRIS proofs. */
  attestors: Address[];
  providers: ReclaimVerifierConfig["providers"];
}

export interface ApiConfig {
  port: number;
  host: string;
  databaseUrl: string;
  /** Connection for the restricted `lokartha_ics` role, when it differs from `databaseUrl`. */
  databaseUrlIcs?: string;
  privyAppId: string;
  privyVerificationKey: string;
  /** Privy DIDs granted admin access. */
  adminPrivyDids: string[];
  /** HMAC-SHA256 key (32 bytes) deriving proof nullifiers. */
  nullifierKey: Uint8Array;
  /** HMAC-SHA256 key (32 bytes) deriving account fingerprints. */
  fingerprintKey: Uint8Array;
  /** AES-256-GCM key (32 bytes) for column encryption. */
  columnKey: Uint8Array;
  /** Witness addresses whose dev proofs are accepted, per source. */
  devWitnesses: Record<WitnessKind, Address>;
  /** Real Reclaim proofs; null when they are not configured, and then every one is refused. */
  reclaim: ReclaimConfig | null;
  corsOrigins: string[];
  /** Local development only: start even when the database login is a superuser or can edit `audit_log`. */
  allowUnsafeDbLogin: boolean;
  /** Lets an admin advance the simulated clock. Never on in production. */
  allowSimClock: boolean;
  chain: ChainConfig;
  /** How often the relayer looks for queued jobs, in milliseconds. */
  relayerPollMs: number;
  /** How often the relayer worker runs the deadline sweeper, in milliseconds. */
  sweepIntervalMs: number;
  /** Blocks a job's transaction must have (itself included) before the relayer confirms it. */
  chainConfirmations: number;
}

export const DEFAULT_PORT = 4000;
export const DEFAULT_RELAYER_POLL_MS = 2000;
export const DEFAULT_SWEEP_INTERVAL_MS = 15_000;
/** Confirmations on the local chain, which never reorganises, and everywhere else. */
export const LOCAL_CONFIRMATIONS = 1;
export const DEFAULT_CONFIRMATIONS = 3;
/** Loopback only: expose the API through a reverse proxy, not by binding wide. */
export const DEFAULT_HOST = "127.0.0.1";
const KEY_BYTES = 32;

const REQUIRED_VARIABLES = [
  "DATABASE_URL",
  "PRIVY_APP_ID",
  "PRIVY_VERIFICATION_KEY",
  "NULLIFIER_HMAC_KEY",
  "ACCOUNT_FINGERPRINT_HMAC_KEY",
  "COLUMN_ENCRYPTION_KEY",
  "DEV_WITNESS_BANK_ADDRESS",
  "DEV_WITNESS_QRIS_ADDRESS",
  "DEV_WITNESS_HR_ADDRESS",
  "DEV_WITNESS_IDEB_ADDRESS",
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

const PortSchema = z.coerce
  .number({ message: "must be an integer between 1 and 65535" })
  .int({ message: "must be an integer between 1 and 65535" })
  .min(1, { message: "must be an integer between 1 and 65535" })
  .max(65535, { message: "must be an integer between 1 and 65535" });

const EnvSchema = z.object({
  API_PORT: PortSchema,
  API_HOST: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_ICS: z.string().min(1).optional(),
  PRIVY_APP_ID: z.string().min(1),
  PRIVY_VERIFICATION_KEY: z.string().min(1),
  ADMIN_PRIVY_DIDS: List,
  NULLIFIER_HMAC_KEY: KeyBytes,
  ACCOUNT_FINGERPRINT_HMAC_KEY: KeyBytes,
  COLUMN_ENCRYPTION_KEY: KeyBytes,
  DEV_WITNESS_BANK_ADDRESS: WitnessAddress,
  DEV_WITNESS_QRIS_ADDRESS: WitnessAddress,
  DEV_WITNESS_HR_ADDRESS: WitnessAddress,
  DEV_WITNESS_IDEB_ADDRESS: WitnessAddress,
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
  API_CORS_ORIGINS: List,
  ALLOW_UNSAFE_DB_LOGIN: z.string().optional(),
  ALLOW_SIM_CLOCK: z.string().optional(),
  CHAIN_RPC_URL: z.url({ message: "must be a URL" }),
  CHAIN_ID: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" }),
  DEPLOYMENTS_FILE: z.string().min(1),
  FEE_RECIPIENT_ADDRESS: WitnessAddress,
  RELAYER_PRIVATE_KEY: PrivateKey,
  ATTESTOR_PRIVATE_KEY: PrivateKey,
  SCORER_PRIVATE_KEY: PrivateKey,
  BRIDGE_PRIVATE_KEY: PrivateKey,
  RELAYER_POLL_MS: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" }),
  SWEEP_INTERVAL_MS: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" }),
  CHAIN_CONFIRMATIONS: z.coerce
    .number({ message: "must be a positive integer" })
    .int({ message: "must be a positive integer" })
    .positive({ message: "must be a positive integer" })
    .optional(),
});

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** The Reclaim block, or null when none of its variables is set; a partly set block is an error. */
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
    anyHashes
      ? undefined
      : "RECLAIM_PROVIDER_HASHES_BANK or RECLAIM_PROVIDER_HASHES_QRIS",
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
  return { attestors, providers };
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
    API_PORT: present(env.API_PORT) ?? DEFAULT_PORT,
    API_HOST: present(env.API_HOST) ?? DEFAULT_HOST,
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
    API_CORS_ORIGINS: env.API_CORS_ORIGINS,
    ALLOW_UNSAFE_DB_LOGIN: present(env.ALLOW_UNSAFE_DB_LOGIN),
    ALLOW_SIM_CLOCK: present(env.ALLOW_SIM_CLOCK),
    CHAIN_RPC_URL: present(env.CHAIN_RPC_URL),
    CHAIN_ID: present(env.CHAIN_ID),
    DEPLOYMENTS_FILE: present(env.DEPLOYMENTS_FILE),
    FEE_RECIPIENT_ADDRESS: present(env.FEE_RECIPIENT_ADDRESS),
    RELAYER_PRIVATE_KEY: present(env.RELAYER_PRIVATE_KEY),
    ATTESTOR_PRIVATE_KEY: present(env.ATTESTOR_PRIVATE_KEY),
    SCORER_PRIVATE_KEY: present(env.SCORER_PRIVATE_KEY),
    BRIDGE_PRIVATE_KEY: present(env.BRIDGE_PRIVATE_KEY),
    RELAYER_POLL_MS: present(env.RELAYER_POLL_MS) ?? DEFAULT_RELAYER_POLL_MS,
    SWEEP_INTERVAL_MS:
      present(env.SWEEP_INTERVAL_MS) ?? DEFAULT_SWEEP_INTERVAL_MS,
    CHAIN_CONFIRMATIONS: present(env.CHAIN_CONFIRMATIONS),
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
  // Days past due are read on chain, so moving only the API's clock on a real
  // chain cannot age a loan; it would only put the two out of step.
  if (values.ALLOW_SIM_CLOCK === "true" && values.CHAIN_ID !== LOCAL_CHAIN_ID) {
    throw new Error(
      `Invalid environment variables: ALLOW_SIM_CLOCK is only allowed on chain ${LOCAL_CHAIN_ID}`,
    );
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
    port: values.API_PORT,
    host: values.API_HOST,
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
    corsOrigins: values.API_CORS_ORIGINS,
    allowUnsafeDbLogin: values.ALLOW_UNSAFE_DB_LOGIN === "true",
    allowSimClock: values.ALLOW_SIM_CLOCK === "true",
    chain: {
      rpcUrl: values.CHAIN_RPC_URL,
      chainId: values.CHAIN_ID,
      keys: roleKeys,
      feeRecipient: values.FEE_RECIPIENT_ADDRESS,
      deployments,
    },
    relayerPollMs: values.RELAYER_POLL_MS,
    sweepIntervalMs: values.SWEEP_INTERVAL_MS,
    chainConfirmations:
      values.CHAIN_CONFIRMATIONS ??
      (values.CHAIN_ID === LOCAL_CHAIN_ID
        ? LOCAL_CONFIRMATIONS
        : DEFAULT_CONFIRMATIONS),
  };
}
