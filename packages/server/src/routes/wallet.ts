import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import {
  getAddress,
  type Hex,
  isAddress,
  isHex,
  recoverMessageAddress,
} from "viem";
import { z } from "zod";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import { users, walletChallenges } from "../db/schema";
import { ApiError } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { Router } from "../router";
import { audit } from "../services/audit";

/** A challenge is valid for this long after it is issued. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const NONCE_BYTES = 16;
const CHALLENGES_PER_MINUTE = 10;
const MINUTE_MS = 60 * 1000;
const WALLET_UNIQUE_INDEX = "users_wallet_address_lower_key";
const SALDO_UNIQUE_INDEX = "users_saldo_address_lower_key";

/** The exact text the wallet signs. */
export function challengeMessage(userId: string, nonce: string): string {
  return `Lokartha: hubungkan wallet ke akun ${userId}\nNonce: ${nonce}`;
}

const BindWallet = z.object({
  address: z.string().refine((value) => isAddress(value, { strict: false })),
  signature: z.string().refine((value): value is Hex => isHex(value)),
});

const InvalidChallenge = (): ApiError => new ApiError(422, "INVALID_REQUEST");

/**
 * Binds a wallet to the account. The frontend signs the challenge with the
 * user's Privy wallet (EIP-191); the server only checks who signed.
 */
export const walletRoutes = (deps: { clock: Clock }): Router =>
  new Router()
    .post(
      "/me/wallet/challenge",
      limitBody(),
      rateLimit({
        key: (c) => c.var.user.id,
        max: CHALLENGES_PER_MINUTE,
        windowMs: MINUTE_MS,
        clock: deps.clock,
      }),
      async (c) => {
        const { user, db } = c.var;
        const nonce = randomBytes(NONCE_BYTES).toString("hex");
        const expiresAt = new Date(deps.clock.nowMs() + CHALLENGE_TTL_MS);
        await db
          .insert(walletChallenges)
          .values({ userId: user.id, nonce, expiresAt });
        return c.json({
          message: challengeMessage(user.id, nonce),
          expiresAt: expiresAt.toISOString(),
        });
      },
    )
    .post("/me/wallet", limitBody(), async (c) => {
      const { user, db } = c.var;
      const body = await parseBody(c, BindWallet);
      const address = getAddress(body.address);
      const now = new Date(deps.clock.nowMs());
      await checkChallenge(db, user.id, address, body.signature as Hex, now);

      try {
        await db.transaction(async (tx) => {
          const [current] = await tx
            .select({ wallet: users.walletAddress })
            .from(users)
            .where(eq(users.id, user.id))
            .for("update");
          if (current?.wallet) {
            // The same address again is a no-op; a change needs an admin,
            // because the old one may be registered on chain.
            if (getAddress(current.wallet) === address) return;
            throw new ApiError(409, "WALLET_BOUND");
          }
          await tx
            .update(users)
            .set({ walletAddress: address, walletBoundAt: now })
            .where(eq(users.id, user.id));
          await audit(tx, {
            actorUserId: user.id,
            action: "user.wallet_bound",
            objectType: "user",
            objectId: user.id,
          });
        });
      } catch (error) {
        if (isUniqueViolation(error, [WALLET_UNIQUE_INDEX])) {
          throw new ApiError(409, "WALLET_BOUND");
        }
        throw error;
      }
      return c.json({ address });
    })
    /**
     * Binds the user's Lokartha wallet (their Privy embedded wallet), whose
     * IDRX is the saldo. Signed the same way as `/me/wallet`; set once.
     */
    .post("/me/saldo-wallet", limitBody(), async (c) => {
      const { user, db } = c.var;
      const body = await parseBody(c, BindWallet);
      const address = getAddress(body.address);
      const now = new Date(deps.clock.nowMs());
      await checkChallenge(db, user.id, address, body.signature as Hex, now);
      try {
        await db.transaction(async (tx) => {
          const [current] = await tx
            .select({ saldo: users.saldoAddress })
            .from(users)
            .where(eq(users.id, user.id))
            .for("update");
          if (current?.saldo) {
            if (getAddress(current.saldo) === address) return;
            throw new ApiError(409, "WALLET_BOUND");
          }
          await tx
            .update(users)
            .set({ saldoAddress: address })
            .where(eq(users.id, user.id));
          await audit(tx, {
            actorUserId: user.id,
            action: "user.saldo_wallet_bound",
            objectType: "user",
            objectId: user.id,
          });
        });
      } catch (error) {
        if (isUniqueViolation(error, [SALDO_UNIQUE_INDEX])) {
          throw new ApiError(409, "WALLET_BOUND");
        }
        throw error;
      }
      return c.json({ address });
    });

/**
 * Spends the user's newest open challenge and checks `address` signed it.
 * The challenge is spent before the signature is looked at, so it can never
 * be tried twice.
 */
async function checkChallenge(
  db: Db,
  userId: string,
  address: string,
  signature: Hex,
  now: Date,
): Promise<void> {
  const [open] = await db
    .select({ id: walletChallenges.id, nonce: walletChallenges.nonce })
    .from(walletChallenges)
    .where(
      and(
        eq(walletChallenges.userId, userId),
        isNull(walletChallenges.usedAt),
        gt(walletChallenges.expiresAt, now),
      ),
    )
    .orderBy(desc(walletChallenges.createdAt))
    .limit(1);
  if (!open) throw InvalidChallenge();
  const [spent] = await db
    .update(walletChallenges)
    .set({ usedAt: now })
    .where(
      and(eq(walletChallenges.id, open.id), isNull(walletChallenges.usedAt)),
    )
    .returning({ id: walletChallenges.id });
  if (!spent) throw InvalidChallenge();
  let signer: string | undefined;
  try {
    signer = await recoverMessageAddress({
      message: challengeMessage(userId, open.nonce),
      signature,
    });
  } catch {
    signer = undefined;
  }
  if (signer === undefined || getAddress(signer) !== address) {
    throw new ApiError(422, "APPROVAL_SIGNER_MISMATCH");
  }
}
