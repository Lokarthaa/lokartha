import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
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
  listWithdrawals,
  prepareCancel,
  prepareWithdrawal,
  signCancel,
  signingOf,
  signWithdrawal,
  WITHDRAWAL_PAGE,
  type WithdrawalRole,
  type WithdrawalRow,
} from "../services/withdrawals";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const Uuid = z.uuid();

/** The body of a request: a positive amount in whole rupiah (400 otherwise). Whether the pool holds that much idle is the pool's to say (409). */
const Request = z.strictObject({
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const Signed = z.strictObject({
  nonce: z.string().max(80),
  signature: z.string().max(200),
});

const Signing = z.enum(["signed", "pending"]);

/** A withdrawal as a staff member reads it in a list. */
export const WithdrawalSummary = z.object({
  id: z.uuid(),
  amount: z.number().int().positive(),
  status: z.enum([
    "signing",
    "requesting",
    "pending",
    "executing",
    "paying_out",
    "paid",
    "cancelling",
    "cancelled",
    "blocked",
    "rejected",
  ]),
  /** When the pool lets it run, as an ISO time; null until the pool has taken the request. */
  executableAt: z.iso.datetime().nullable(),
  /** The pool's error name when a call of the withdrawal reverted. */
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type WithdrawalSummary = z.infer<typeof WithdrawalSummary>;

/** One withdrawal, with what each signer has done. */
export const WithdrawalDetail = WithdrawalSummary.extend({
  signing: z.object({
    manager: Signing,
    supervisor: Signing,
    /** A signer has signed the cancellation. */
    cancel: Signing,
  }),
});
export type WithdrawalDetail = z.infer<typeof WithdrawalDetail>;

export const WithdrawalList = z.object({
  withdrawals: z.array(WithdrawalSummary).max(WITHDRAWAL_PAGE),
});
export type WithdrawalList = z.infer<typeof WithdrawalList>;

/** The body of `POST /koperasi/:id/withdrawals`' answer, and of a signature's: what became of the withdrawal. */
export const WithdrawalCreated = z.object({
  id: z.uuid(),
  amount: z.number().int().positive(),
  status: z.literal("signing"),
});
export const WithdrawalSigned = z.object({
  /** The queued pool call; null while the other signer has not signed. */
  jobId: z.uuid().nullable(),
});
export const WithdrawalCancelQueued = z.object({ jobId: z.uuid() });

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
 * blocked withdrawal is cancelled by one signer of any role. Everything is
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

  /** Any signer of the koperasi may cancel. */
  const requireSigner = (c: Context<AppEnv>): Promise<unknown> =>
    requireKoperasiRole(c, c.req.param("id") ?? "", STAFF_ROLES);

  return new Hono<AppEnv>()
    .post("/koperasi/:id/withdrawals", limitBody(), limiter, async (c) => {
      await requireKoperasiRole(c, c.req.param("id"), ["koperasi_manager"]);
      const { amount } = await parseBody(c, Request);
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
          await prepareWithdrawal(contextOf(c), {
            withdrawal,
            userId: c.var.user.id,
            role,
          }),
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
        const body = await parseBody(c, Signed);
        return c.json(
          WithdrawalSigned.parse(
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
      "/koperasi/:id/withdrawals/:wid/cancel/prepare",
      limitBody(),
      limiter,
      async (c) => {
        await requireSigner(c);
        const withdrawal = await withdrawalOf(c);
        return c.json(
          await prepareCancel(contextOf(c), {
            withdrawal,
            userId: c.var.user.id,
          }),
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
        const body = await parseBody(c, Signed);
        return c.json(
          WithdrawalCancelQueued.parse(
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
