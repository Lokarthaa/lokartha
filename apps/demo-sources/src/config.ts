import type { SourceKind } from "@lokartha/shared";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

export interface DemoSourcesConfig {
  /** Shared demo password; the username is a persona id. */
  loginPassword: string;
  /** HMAC key for session cookies. */
  sessionSecret: string;
  /** One distinct witness key per source, used to sign dev proofs. */
  signerKeys: Record<SourceKind, Hex>;
  /** Seed passed to `generatePersona`. */
  personaSeed: number;
  /** Demo only: any non-empty username and password logs in. */
  anyLogin?: boolean;
  /** Adds `Secure` to session cookies. */
  production: boolean;
  /** Origin the signed proof urls point at; defaults to localhost on the default port. */
  publicBaseUrl?: string;
  /** App origins a bank connection may return to, besides this machine. */
  appOrigins?: string[];
  /** Clock in epoch milliseconds; tests inject it. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Moves bank statements forward by whole weeks so they end in the past week;
   * the sample data has fixed dates. The running server sets it.
   */
  rollToToday?: boolean;
  /** Serve six months of history instead of the 120-day sample. */
  sixMonths?: boolean;
}

export const DEFAULT_PORT = 4100;
/** Loopback only: the mock sources are not meant to be reachable from the network. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PERSONA_SEED = 1;
const MIN_SESSION_SECRET_LENGTH = 32;

const REQUIRED_VARIABLES = [
  "DEMO_SOURCES_LOGIN_PASSWORD",
  "DEMO_SOURCES_SESSION_SECRET",
  "DEMO_SOURCES_BANK_SIGNER_KEY",
  "DEMO_SOURCES_QRIS_SIGNER_KEY",
  "DEMO_SOURCES_HR_SIGNER_KEY",
  "DEMO_SOURCES_IDEB_SIGNER_KEY",
] as const;

const SIGNER_VARIABLES: Record<SourceKind, string> = {
  bank: "DEMO_SOURCES_BANK_SIGNER_KEY",
  qris: "DEMO_SOURCES_QRIS_SIGNER_KEY",
  payroll: "DEMO_SOURCES_HR_SIGNER_KEY",
  ideb: "DEMO_SOURCES_IDEB_SIGNER_KEY",
};

/**
 * The origin of an http(s) url that has no credentials, path (other than
 * "/"), query or fragment; undefined for anything else.
 */
function originOf(value: string): string | undefined {
  if (value.includes("?") || value.includes("#")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const httpLike = url.protocol === "http:" || url.protocol === "https:";
  const bare = url.pathname === "/" && !url.username && !url.password;
  return httpLike && bare ? url.origin : undefined;
}

/** The configured public origin, else localhost on `port`. */
export function resolvePublicBaseUrl(
  configured: string | undefined,
  port: number,
): string {
  return configured ?? `http://localhost:${port}`;
}

function isUsableKey(value: string): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    return false;
  }
  try {
    privateKeyToAccount(value as Hex);
    return true;
  } catch {
    return false;
  }
}

const SignerKey = z.string().refine(isUsableKey, {
  message: "must be a valid 32-byte hex private key (0x…)",
});

const EnvSchema = z.object({
  DEMO_SOURCES_LOGIN_PASSWORD: z.string().min(1),
  DEMO_SOURCES_SESSION_SECRET: z.string().min(MIN_SESSION_SECRET_LENGTH, {
    message: `must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
  }),
  DEMO_SOURCES_BANK_SIGNER_KEY: SignerKey,
  DEMO_SOURCES_QRIS_SIGNER_KEY: SignerKey,
  DEMO_SOURCES_HR_SIGNER_KEY: SignerKey,
  DEMO_SOURCES_IDEB_SIGNER_KEY: SignerKey,
  DEMO_SOURCES_PUBLIC_URL: z
    .string()
    .refine((value) => originOf(value) !== undefined, {
      message: "must be an http(s) origin without path, query or fragment",
    })
    .transform((value) => originOf(value) as string)
    .optional(),
  DEMO_SOURCES_PERSONA_SEED: z.coerce
    .number({ message: "must be a non-negative integer" })
    .int({ message: "must be a non-negative integer" })
    .nonnegative({ message: "must be a non-negative integer" })
    .max(Number.MAX_SAFE_INTEGER),
  DEMO_SOURCES_HOST: z.string().min(1),
  DEMO_SOURCES_PORT: z.coerce
    .number({ message: "must be an integer between 1 and 65535" })
    .int({ message: "must be an integer between 1 and 65535" })
    .min(1, { message: "must be an integer between 1 and 65535" })
    .max(65535, { message: "must be an integer between 1 and 65535" }),
});

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Reads and validates the process environment. Throws one error that names
 * every missing or invalid variable, so a deploy fails fast and clearly.
 */
export function loadConfig(
  env: Record<string, string | undefined>,
): DemoSourcesConfig & { host: string; port: number } {
  const missing = REQUIRED_VARIABLES.filter((name) => !present(env[name]));
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }

  const parsed = EnvSchema.safeParse({
    DEMO_SOURCES_LOGIN_PASSWORD: env.DEMO_SOURCES_LOGIN_PASSWORD,
    DEMO_SOURCES_SESSION_SECRET: env.DEMO_SOURCES_SESSION_SECRET,
    DEMO_SOURCES_BANK_SIGNER_KEY: present(env.DEMO_SOURCES_BANK_SIGNER_KEY),
    DEMO_SOURCES_QRIS_SIGNER_KEY: present(env.DEMO_SOURCES_QRIS_SIGNER_KEY),
    DEMO_SOURCES_HR_SIGNER_KEY: present(env.DEMO_SOURCES_HR_SIGNER_KEY),
    DEMO_SOURCES_IDEB_SIGNER_KEY: present(env.DEMO_SOURCES_IDEB_SIGNER_KEY),
    DEMO_SOURCES_PUBLIC_URL: present(env.DEMO_SOURCES_PUBLIC_URL),
    DEMO_SOURCES_PERSONA_SEED:
      present(env.DEMO_SOURCES_PERSONA_SEED) ?? DEFAULT_PERSONA_SEED,
    DEMO_SOURCES_HOST: present(env.DEMO_SOURCES_HOST) ?? DEFAULT_HOST,
    DEMO_SOURCES_PORT: present(env.DEMO_SOURCES_PORT) ?? DEFAULT_PORT,
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${String(issue.path[0])}: ${issue.message}`,
    );
    throw new Error(`Invalid environment variables: ${problems.join("; ")}`);
  }
  const values = parsed.data;

  const signerKeys: Record<SourceKind, Hex> = {
    bank: values.DEMO_SOURCES_BANK_SIGNER_KEY as Hex,
    qris: values.DEMO_SOURCES_QRIS_SIGNER_KEY as Hex,
    payroll: values.DEMO_SOURCES_HR_SIGNER_KEY as Hex,
    ideb: values.DEMO_SOURCES_IDEB_SIGNER_KEY as Hex,
  };
  const distinct = new Set(
    Object.values(signerKeys).map((key) => key.toLowerCase()),
  );
  if (distinct.size !== Object.keys(signerKeys).length) {
    throw new Error(
      `Invalid environment variables: signer keys must be distinct (${Object.values(SIGNER_VARIABLES).join(", ")})`,
    );
  }

  return {
    loginPassword: values.DEMO_SOURCES_LOGIN_PASSWORD,
    sessionSecret: values.DEMO_SOURCES_SESSION_SECRET,
    signerKeys,
    personaSeed: values.DEMO_SOURCES_PERSONA_SEED,
    anyLogin: env.DEMO_SOURCES_ANY_LOGIN === "true",
    appOrigins: [originOf(present(env.PUBLIC_APP_URL) ?? "")].filter(
      (origin): origin is string => origin !== undefined,
    ),
    production: env.NODE_ENV === "production",
    publicBaseUrl: resolvePublicBaseUrl(
      values.DEMO_SOURCES_PUBLIC_URL,
      values.DEMO_SOURCES_PORT,
    ),
    host: values.DEMO_SOURCES_HOST,
    port: values.DEMO_SOURCES_PORT,
  };
}
