import {
  JobQueued,
  PreparedApproval,
  RecoveryRead,
  RecoverySignersBody,
  RecoveryTransaction,
  SignedBody,
  TxHashBody,
  Uuid,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { Hex, PublicClient } from "viem";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { koperasi } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  cancelSigned,
  confirmRecoveryTransaction,
  latestRecovery,
  prepareRecoveryCancel,
  prepareRecoveryTransaction,
  type RecoveryContext,
  type RecoveryRow,
  signRecoveryCancel,
} from "../services/pool-recovery";
import { adminTarget } from "./koperasi";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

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
      const { txHash } = await parseBody(c, TxHashBody);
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
          PreparedApproval.parse(
            await prepareRecoveryCancel(contextOf(c), {
              recovery,
              userId: c.var.user.id,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/recovery/cancel/sign",
      limitBody(),
      limiter,
      async (c) => {
        const recovery = await cancellable(c);
        const body = await parseBody(c, SignedBody);
        return c.json(
          JobQueued.parse(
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
