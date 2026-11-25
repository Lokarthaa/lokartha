import {
  createRemoteJWKSet,
  errors,
  importSPKI,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import type { Clock } from "../clock";
import { logger } from "../logger";

export interface AuthVerifier {
  /** The verified identity behind an access token, or null when it is not valid. */
  verify(token: string): Promise<{ privyDid: string } | null>;
}

const ISSUER = "privy.io";
const ALGORITHM = "ES256";
const DID_PREFIX = "did:privy:";

type VerificationKey = Awaited<ReturnType<typeof importSPKI>>;

/** Privy's public key set for an app; Privy rotates keys behind it. */
export function privyJwks(appId: string): JWTVerifyGetKey {
  return createRemoteJWKSet(
    new URL(
      `https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId)}/jwks.json`,
    ),
  );
}

/**
 * Verifies Privy access tokens against the app's ES256 verification key: a
 * PEM pinned in configuration (verified offline), or Privy's published key
 * set for the app (fetched and cached): issuer `privy.io`, audience the app id,
 * and a valid `exp`. The DID is the `sub` claim. Every failure yields null;
 * the reason never reaches the client.
 */
export class PrivyAuthVerifier implements AuthVerifier {
  private readonly key: Promise<VerificationKey | JWTVerifyGetKey>;

  constructor(
    private readonly appId: string,
    key: string | JWTVerifyGetKey,
    private readonly clock: Clock,
  ) {
    this.key =
      typeof key === "string"
        ? importSPKI(key, ALGORITHM)
        : Promise.resolve(key);
    // verify() and ready() observe the rejection; this only avoids an
    // unhandled-rejection report in between.
    this.key.catch(() => undefined);
  }

  /** Rejects when the verification key is unusable, so a deploy can fail fast. */
  async ready(): Promise<void> {
    await this.key;
  }

  async verify(token: string): Promise<{ privyDid: string } | null> {
    try {
      const options = {
        issuer: ISSUER,
        audience: this.appId,
        algorithms: [ALGORITHM],
        currentDate: new Date(this.clock.nowMs()),
        // A token that never expires, or names nobody, is not a login.
        requiredClaims: ["exp", "sub"],
      };
      const key = await this.key;
      const { payload } =
        typeof key === "function"
          ? await jwtVerify(token, key, options)
          : await jwtVerify(token, key, options);
      const { sub } = payload;
      if (
        typeof sub !== "string" ||
        !sub.startsWith(DID_PREFIX) ||
        sub.length === DID_PREFIX.length
      ) {
        return null;
      }
      return { privyDid: sub };
    } catch (error) {
      // A bad token is routine and stays silent; anything else (an unusable
      // key, say) is logged by name only.
      if (!(error instanceof errors.JOSEError)) {
        logger.info("auth_verify_error", {
          name: error instanceof Error ? error.name : "unknown",
        });
      }
      return null;
    }
  }
}
