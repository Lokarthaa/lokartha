import {
  ChangeCreated,
  ChangeDetail,
  ChangeInput,
  ChangeList,
  ChangeSummary,
  JobQueued,
  JobQueuedWhenSigned,
  PreparedApproval,
  SignedBody,
  Uuid,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { poolChanges } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  type ChangeContext,
  type ChangeRole,
  type ChangeRow,
  createChange,
  listChanges,
  prepareChange,
  prepareChangeCancel,
  proposalSlot,
  signChange,
  signChangeCancel,
} from "../services/pool-changes";
import { signingOf } from "../services/withdrawals";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const summaryOf = (row: ChangeRow): ChangeSummary =>
  ChangeSummary.parse({
    id: row.id,
    kind: row.kind,
    params: row.params,
    status: row.status,
    executableAt: row.executableAt?.toISOString() ?? null,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
  });

/**
 * A koperasi's delayed changes. The manager or the supervisor proposes; the
 * manager and the supervisor each prepare and sign; the relayer proposes it to
 * the governance, executes it once the delay is over, and any signer may cancel
 * it while it waits (but not the one a removal is about). Everything is read
 * from, and checked against, the stored change: the body only ever carries the
 * input of a new one and a signature.
 */
export function changeRoutes(deps: {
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
  const contextOf = (c: Context<AppEnv>): ChangeContext => ({
    db: c.var.db,
    config,
    clock,
    client,
  });

  /** The change named in the path, of the koperasi named in it; any other is a 404. */
  async function changeOf(c: Context<AppEnv>): Promise<ChangeRow> {
    const koperasiId = c.req.param("id");
    const id = c.req.param("cid");
    if (koperasiId === undefined || id === undefined) throw new NotFound();
    if (!Uuid.safeParse(id).success) throw new NotFound();
    const [row] = await c.var.db
      .select()
      .from(poolChanges)
      .where(
        and(eq(poolChanges.id, id), eq(poolChanges.koperasiId, koperasiId)),
      );
    if (!row) throw new NotFound();
    return row;
  }

  /** The caller's role in a proposal: the manager's or the supervisor's. Anyone else is a 404. */
  async function proposalRole(c: Context<AppEnv>): Promise<ChangeRole> {
    const koperasiId = c.req.param("id") ?? "";
    await requireKoperasiRole(c, koperasiId, [
      "koperasi_manager",
      "koperasi_supervisor",
    ]);
    return proposalSlot(contextOf(c), koperasiId, c.var.user.id);
  }

  /** Any signer of the koperasi may read, and cancel. */
  const requireSigner = (c: Context<AppEnv>): Promise<unknown> =>
    requireKoperasiRole(c, c.req.param("id") ?? "", STAFF_ROLES);

  return new Hono<AppEnv>()
    .post("/koperasi/:id/changes", limitBody(), limiter, async (c) => {
      await proposalRole(c);
      const change = await parseBody(c, ChangeInput);
      const row = await createChange(contextOf(c), {
        koperasiId: c.req.param("id"),
        userId: c.var.user.id,
        change,
      });
      return c.json(
        ChangeCreated.parse({ id: row.id, kind: row.kind, status: row.status }),
        201,
      );
    })
    .get("/koperasi/:id/changes", limitBody(), async (c) => {
      await requireSigner(c);
      const rows = await listChanges(c.var.db, c.req.param("id"));
      return c.json(ChangeList.parse({ changes: rows.map(summaryOf) }));
    })
    .get("/koperasi/:id/changes/:cid", limitBody(), async (c) => {
      await requireSigner(c);
      const row = await changeOf(c);
      const signing = (await signingOf(c.var.db, [row.id])).get(row.id);
      if (!signing) throw new Error("signing state missing");
      return c.json(ChangeDetail.parse({ ...summaryOf(row), signing }));
    })
    .post(
      "/koperasi/:id/changes/:cid/prepare",
      limitBody(),
      limiter,
      async (c) => {
        const role = await proposalRole(c);
        const change = await changeOf(c);
        return c.json(
          PreparedApproval.parse(
            await prepareChange(contextOf(c), {
              change,
              userId: c.var.user.id,
              role,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/changes/:cid/sign",
      limitBody(),
      limiter,
      async (c) => {
        const role = await proposalRole(c);
        const change = await changeOf(c);
        const body = await parseBody(c, SignedBody);
        return c.json(
          JobQueuedWhenSigned.parse(
            await signChange(contextOf(c), {
              change,
              userId: c.var.user.id,
              role,
              nonce: body.nonce,
              signature: body.signature,
            }),
          ),
          202,
        );
      },
    )
    .post(
      "/koperasi/:id/changes/:cid/cancel/prepare",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const change = await changeOf(c);
        return c.json(
          PreparedApproval.parse(
            await prepareChangeCancel(contextOf(c), {
              change,
              userId: c.var.user.id,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/changes/:cid/cancel/sign",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const change = await changeOf(c);
        const body = await parseBody(c, SignedBody);
        return c.json(
          JobQueued.parse(
            await signChangeCancel(contextOf(c), {
              change,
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
