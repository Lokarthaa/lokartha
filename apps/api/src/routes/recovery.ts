import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { type Hex, isHex, type PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { koperasi, RECOVERY_STATUSES } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  cancelSigned,
  confirmRecoveryTransaction,
  latestRecovery,
  MAX_SIGNERS_PER_ROLE,
  prepareRecoveryCancel,
  prepareRecoveryTransaction,
  type RecoveryContext,
  type RecoveryRow,
  signRecoveryCancel,
} from "../services/pool-recovery";
import { adminTarget } from "./koperasi";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const Uuid = z.uuid();

const SignerIds = z.array(z.uuid()).min(1).max(MAX_SIGNERS_PER_ROLE);

/** The body of `POST /admin/koperasi/:id/recovery/transaction`: the users who sign for the koperasi after the recovery, by role. Wallets are the koperasi's own, never the request's. */
export const RecoverySignersBody = z.strictObject({
  officers: SignerIds,
  managers: SignerIds,
  supervisors: SignerIds,
});
export type RecoverySignersBody = z.infer<typeof RecoverySignersBody>;

/** The call the admin's wallet sends to propose the recovery. */
export const RecoveryTransaction = z.object({
  to: z.string(),
  data: z.string(),
  chainId: z.number().int(),
  /** Plain Indonesian. */
  summary: z.string(),
});
export type RecoveryTransaction = z.infer<typeof RecoveryTransaction>;

/** The body of `POST /admin/koperasi/:id/recovery`: the transaction the admin's wallet sent. */
export const ConfirmRecoveryBody = z.strictObject({
  txHash: z
    .string()
    .refine((value) => isHex(value, { strict: true }) && value.length === 66),
});

const Signed = z.strictObject({
  nonce: z.string().max(80),
  signature: z.string().max(200),
});

const Signing = z.enum(["signed", "pending"]);

/** A recovery as the koperasi's staff and the admin read it: users, never wallets. */
export const RecoveryView = z.object({
  id: z.uuid(),
  status: z.enum(RECOVERY_STATUSES),
  /** When the governance lets it run, as an ISO time; null until the admin's proposal is recorded. */
  executableAt: z.iso.datetime().nullable(),
  newSigners: z.object({
    officers: z.array(z.uuid()),
    managers: z.array(z.uuid()),
    supervisors: z.array(z.uuid()),
  }),
  /** A manager or supervisor of the old set has signed the cancellation. */
  cancel: Signing,
  /** The governance's error name when a call of the recovery reverted. */
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type RecoveryView = z.infer<typeof RecoveryView>;

/** The answer to a read and to a confirmation: the latest recovery, or null when the koperasi has had none. */
export const RecoveryRead = z.object({ recovery: RecoveryView.nullable() });
export type RecoveryRead = z.infer<typeof RecoveryRead>;

export const RecoveryCancelQueued = z.object({ jobId: z.uuid() });

/**
 * A koperasi's emergency recovery of its signers. The admin's wallet proposes
 * it (the API prepares the transaction and records it from the receipt); a
 * manager or supervisor of the old set may cancel it while it waits (prepare
 * and sign); the relayer executes it once the delay is over. Everything is read
 * from, and checked against, the stored recovery: the body only ever carries
 * the users of a new one, a transaction hash and a signature.
 */
export function recoveryRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });
  const contextOf = (c: Context<AppEnv>): RecoveryContext => ({
    db: c.var.db,
    config,
    clock,
    client,
  });

  async function viewOf(
    c: Context<AppEnv>,
    row: RecoveryRow | undefined,
  ): Promise<RecoveryRead> {
    if (!row) return RecoveryRead.parse({ recovery: null });
    return RecoveryRead.parse({
      recovery: {
        id: row.id,
        status: row.status,
        executableAt: row.executableAt?.toISOString() ?? null,
        newSigners: row.newSigners,
        cancel: (await cancelSigned(c.var.db, row, clock.nowMs()))
          ? "signed"
          : "pending",
        lastError: row.lastError,
        createdAt: row.createdAt.toISOString(),
      },
    });
  }

  /** The koperasi's staff, to cancel; and its latest recovery, which is the one that can be cancelled. */
  async function cancellable(c: Context<AppEnv>): Promise<RecoveryRow> {
    const koperasiId = c.req.param("id") ?? "";
    await requireKoperasiRole(c, koperasiId, STAFF_ROLES);
    const row = await latestRecovery(c.var.db, koperasiId);
    if (!row) throw new NotFound();
    return row;
  }

  return new Hono<AppEnv>()
    .post(
      "/admin/koperasi/:id/recovery/transaction",
      limitBody(),
      limiter,
      async (c) => {
        const target = await adminTarget(c.var, c.req.param("id"));
        const body = await parseBody(c, RecoverySignersBody);
        return c.json(
          RecoveryTransaction.parse(
            await prepareRecoveryTransaction(
              contextOf(c),
              target,
              body,
              c.var.user.id,
            ),
          ),
        );
      },
    )
    .post("/admin/koperasi/:id/recovery", limitBody(), limiter, async (c) => {
      const target = await adminTarget(c.var, c.req.param("id"));
      const { txHash } = await parseBody(c, ConfirmRecoveryBody);
      const row = await confirmRecoveryTransaction(
        contextOf(c),
        target,
        txHash as Hex,
        c.var.user.id,
      );
      return c.json(await viewOf(c, row));
    })
    .get("/koperasi/:id/recovery", limitBody(), async (c) => {
      const koperasiId = c.req.param("id");
      if (c.var.user.isAdmin) {
        if (!Uuid.safeParse(koperasiId).success) throw new NotFound();
        const [found] = await c.var.db
          .select({ id: koperasi.id })
          .from(koperasi)
          .where(eq(koperasi.id, koperasiId));
        if (!found) throw new NotFound();
      } else {
        await requireKoperasiRole(c, koperasiId, STAFF_ROLES);
      }
      return c.json(
        await viewOf(c, await latestRecovery(c.var.db, koperasiId)),
      );
    })
    .post(
      "/koperasi/:id/recovery/cancel/prepare",
      limitBody(),
      limiter,
      async (c) => {
        const recovery = await cancellable(c);
        return c.json(
          await prepareRecoveryCancel(contextOf(c), {
            recovery,
            userId: c.var.user.id,
          }),
        );
      },
    )
    .post(
      "/koperasi/:id/recovery/cancel/sign",
      limitBody(),
      limiter,
      async (c) => {
        const recovery = await cancellable(c);
        const body = await parseBody(c, Signed);
        return c.json(
          RecoveryCancelQueued.parse(
            await signRecoveryCancel(contextOf(c), {
              recovery,
              userId: c.var.user.id,
              nonce: body.nonce,
              signature: body.signature,
            }),
          ),
          202,
        );
      },
    );
}
