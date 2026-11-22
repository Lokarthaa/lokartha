import { type CryptoKey, exportSPKI, generateKeyPair, SignJWT } from "jose";

/** The Privy app id the test verifier and tokens agree on. */
export const TEST_APP_ID = "test-app-id";

const ALGORITHM = "ES256";
const ONE_HOUR_SECONDS = 3600;

/** 2026-11-21T00:00:00Z: the instant the test app's clock is frozen at. */
export const TEST_NOW_MS = Date.UTC(2026, 10, 21);
export const TEST_NOW_S = TEST_NOW_MS / 1000;

// One keypair per test file: vitest loads this module once per file.
const keys = await generateKeyPair(ALGORITHM);

/** The SPKI PEM a `PrivyAuthVerifier` needs to accept `signTestToken` tokens. */
export const testVerificationKeyPem: string = await exportSPKI(keys.publicKey);

/** A private key unrelated to the test verification key. */
export async function generateOtherKey(): Promise<CryptoKey> {
  return (await generateKeyPair(ALGORITHM)).privateKey;
}

export interface TestTokenOptions {
  /** Audience; defaults to `TEST_APP_ID`. */
  aud?: string;
  /** Expiry in epoch seconds; defaults to one hour after `TEST_NOW_S`. */
  exp?: number;
  /** Signing key; defaults to the key `testVerificationKeyPem` verifies. */
  key?: CryptoKey;
  /** Issue time in epoch seconds, for an app whose clock is not `TEST_NOW_S`. */
  nowS?: number;
}

/** A Privy-shaped access token (ES256, iss `privy.io`) for `did`. */
export function signTestToken(
  did: string,
  options: TestTokenOptions = {},
): Promise<string> {
  const now = options.nowS ?? TEST_NOW_S;
  return new SignJWT({})
    .setProtectedHeader({ alg: ALGORITHM, typ: "JWT" })
    .setIssuer("privy.io")
    .setAudience(options.aud ?? TEST_APP_ID)
    .setSubject(did)
    .setIssuedAt(now)
    .setExpirationTime(options.exp ?? now + ONE_HOUR_SECONDS)
    .sign(options.key ?? keys.privateKey);
}

/** Sign exactly `build`'s claims with the test key, for malformed-token tests. */
export function signRawToken(
  build: (jwt: SignJWT) => SignJWT,
): Promise<string> {
  return build(new SignJWT({}).setProtectedHeader({ alg: ALGORITHM })).sign(
    keys.privateKey,
  );
}
