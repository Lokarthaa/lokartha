import { errors, importSPKI, jwtVerify } from "jose";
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

/**
 * Verifies Privy access tokens offline against the app's ES256 verification
 * key (PEM, from the Privy dashboard): issuer `privy.io`, audience the app id,
 * and a valid `exp`. The DID is the `sub` claim. Every failure yields null;
 * the reason never reaches the client.
 */
export class PrivyAuthVerifier implements AuthVerifier {
  private readonly key: Promise<VerificationKey>;

  constructor(
    private readonly appId: string,
    pemKey: string,
    private readonly clock: Clock,
  ) {
    this.key = importSPKI(pemKey, ALGORITHM);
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
      const { payload } = await jwtVerify(token, await this.key, {
        issuer: ISSUER,
        audience: this.appId,
        algorithms: [ALGORITHM],
        currentDate: new Date(this.clock.nowMs()),
        // A token that never expires, or names nobody, is not a login.
        requiredClaims: ["exp", "sub"],
      });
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
