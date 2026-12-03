import {
  JobQueued,
  JobQueuedWhenSigned,
  PreparedApproval,
  SignedBody,
  Uuid,
  WithdrawalCreated,
  WithdrawalDetail,
  WithdrawalDiscarded,
  WithdrawalList,
  WithdrawalRequestBody,
  type WithdrawalSummary,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { withdrawals } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import type { PoolApprovalContext } from "../services/pool-approvals";
import {
  createWithdrawal,
  discardWithdrawal,
  listWithdrawals,
  prepareCancel,
  prepareWithdrawal,
  signCancel,
  signingOf,
  signWithdrawal,
  type WithdrawalRole,
  type WithdrawalRow,
} from "../services/withdrawals";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const summaryOf = (row: WithdrawalRow): WithdrawalSummary => ({
  id: row.id,
  amount: row.amount,
  status: row.status as WithdrawalSummary["status"],
  executableAt: row.executableAt?.toISOString() ?? null,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
});

/**
 * A koperasi's cash withdrawals. The manager asks; the manager and the
 * supervisor each prepare and sign; the relayer sends the request, then the
 * execution once the delay is over, and the bridge pays out. A pending or
 * blocked withdrawal is cancelled by one signer of any role, and one still
 * being signed is dropped by one, with no call on chain. Everything is
 * read from, and checked against, the stored withdrawal: the body only ever
 * carries the amount of a new one and a signature.
 */
export function withdrawalRoutes(deps: {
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
  const contextOf = (c: Context<AppEnv>): PoolApprovalContext => ({
    db: c.var.db,
    config,
    clock,
    client,
  });

  /** The withdrawal named in the path, of the koperasi named in it; any other is a 404. */
  async function withdrawalOf(c: Context<AppEnv>): Promise<WithdrawalRow> {
    const koperasiId = c.req.param("id");
    const id = c.req.param("wid");
    if (koperasiId === undefined || id === undefined) throw new NotFound();
    if (!Uuid.safeParse(id).success) throw new NotFound();
    const [row] = await c.var.db
      .select()
      .from(withdrawals)
      .where(
        and(eq(withdrawals.id, id), eq(withdrawals.koperasiId, koperasiId)),
      );
    if (!row) throw new NotFound();
    return row;
  }

  /** The caller's role in a request: the manager's or the supervisor's. Anyone else is a 404. */
  async function requestRole(c: Context<AppEnv>): Promise<WithdrawalRole> {
    const membership = await requireKoperasiRole(c, c.req.param("id") ?? "", [
      "koperasi_manager",
      "koperasi_supervisor",
    ]);
    return membership.role === "koperasi_manager" ? "manager" : "supervisor";
  }

  /** Any signer of the koperasi may cancel or discard. */
  const requireSigner = (c: Context<AppEnv>): Promise<unknown> =>
    requireKoperasiRole(c, c.req.param("id") ?? "", STAFF_ROLES);

  return new Hono<AppEnv>()
    .post("/koperasi/:id/withdrawals", limitBody(), limiter, async (c) => {
      await requireKoperasiRole(c, c.req.param("id"), ["koperasi_manager"]);
      const { amount } = await parseBody(c, WithdrawalRequestBody);
      const row = await createWithdrawal(contextOf(c), {
        koperasiId: c.req.param("id"),
        userId: c.var.user.id,
        amount,
      });
      return c.json(
        WithdrawalCreated.parse({
          id: row.id,
          amount: row.amount,
          status: row.status,
        }),
        201,
      );
    })
    .get("/koperasi/:id/withdrawals", limitBody(), async (c) => {
      await requireSigner(c);
      const rows = await listWithdrawals(c.var.db, c.req.param("id"));
      return c.json(WithdrawalList.parse({ withdrawals: rows.map(summaryOf) }));
    })
    .get("/koperasi/:id/withdrawals/:wid", limitBody(), async (c) => {
      await requireSigner(c);
      const row = await withdrawalOf(c);
      const signing = (await signingOf(c.var.db, [row.id])).get(row.id);
      if (!signing) throw new Error("signing state missing");
      return c.json(WithdrawalDetail.parse({ ...summaryOf(row), signing }));
    })
    .post(
      "/koperasi/:id/withdrawals/:wid/prepare",
      limitBody(),
      limiter,
      async (c) => {
        const role = await requestRole(c);
        const withdrawal = await withdrawalOf(c);
        return c.json(
          PreparedApproval.parse(
            await prepareWithdrawal(contextOf(c), {
              withdrawal,
              userId: c.var.user.id,
              role,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/withdrawals/:wid/sign",
      limitBody(),
      limiter,
      async (c) => {
        const role = await requestRole(c);
        const withdrawal = await withdrawalOf(c);
        const body = await parseBody(c, SignedBody);
        return c.json(
          JobQueuedWhenSigned.parse(
            await signWithdrawal(contextOf(c), {
              withdrawal,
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
      "/koperasi/:id/withdrawals/:wid/discard",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const withdrawal = await withdrawalOf(c);
        return c.json(
          WithdrawalDiscarded.parse(
            await discardWithdrawal(contextOf(c), {
              withdrawal,
              userId: c.var.user.id,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/withdrawals/:wid/cancel/prepare",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const withdrawal = await withdrawalOf(c);
        return c.json(
          PreparedApproval.parse(
            await prepareCancel(contextOf(c), {
              withdrawal,
              userId: c.var.user.id,
            }),
          ),
        );
      },
    )
    .post(
      "/koperasi/:id/withdrawals/:wid/cancel/sign",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const withdrawal = await withdrawalOf(c);
        const body = await parseBody(c, SignedBody);
        return c.json(
          JobQueued.parse(
            await signCancel(contextOf(c), {
              withdrawal,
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
