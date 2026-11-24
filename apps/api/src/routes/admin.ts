import { JobQueued } from "@lokartha/shared";
import { and, desc, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { getAddress, type PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { RELAYER_JOB_STATUSES, relayerJobs } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { JOB_KINDS, requeueJob } from "../relayer/jobs";
import { readKoperasiOverview } from "../services/admin-overview";
import { audit } from "../services/audit";
import { retryDisbursement } from "../services/disbursement-retry";
import { retryWithdrawalBurn } from "../services/withdrawals";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
/** The most jobs a listing returns, newest first. */
const LIST_LIMIT = 200;

const Uuid = z.uuid();
const ListQuery = z.strictObject({
  status: z.enum(RELAYER_JOB_STATUSES).optional(),
  kind: z.enum(JOB_KINDS).optional(),
  applicationId: z.uuid().optional(),
});
const Requeue = z.strictObject({ resign: z.boolean().optional() });

/** Admin only; anyone else sees what an unknown route shows. */
export function requireAdmin(c: Context<AppEnv>): void {
  if (!c.var.user.isAdmin) throw new NotFound();
}

/**
 * What an admin does about a stuck loan: see every koperasi at a glance (its
 * pool, loans, alarms and last reconciliation), see the relayer's jobs (never their
 * arguments or receipts), put a stuck job back in the queue, and queue a
 * reverted disbursement or burn (a loan's, or a koperasi's withdrawal) again once
 * its cause is gone. Each change is
 * audited.
 */
export function adminRoutes(deps: {
  config: Pick<ApiConfig, "chain">;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const factory = getAddress(config.chain.deployments.factory);
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .get("/admin/koperasi/overview", limitBody(), limiter, async (c) => {
      requireAdmin(c);
      return c.json(
        await readKoperasiOverview({ db: c.var.db, client, factory }),
      );
    })
    .get("/admin/relayer-jobs", limitBody(), limiter, async (c) => {
      requireAdmin(c);
      const query = ListQuery.safeParse(c.req.query());
      if (!query.success) throw new InvalidRequest();
      const { status, kind, applicationId } = query.data;
      const jobs = await c.var.db
        .select({
          id: relayerJobs.id,
          kind: relayerJobs.kind,
          status: relayerJobs.status,
          attempts: relayerJobs.attempts,
          lastError: relayerJobs.lastError,
          txHash: relayerJobs.txHash,
          createdAt: relayerJobs.createdAt,
        })
        .from(relayerJobs)
        .where(
          and(
            status ? eq(relayerJobs.status, status) : undefined,
            kind ? eq(relayerJobs.kind, kind) : undefined,
            applicationId
              ? eq(relayerJobs.applicationId, applicationId)
              : undefined,
          ),
        )
        .orderBy(desc(relayerJobs.createdAt), desc(relayerJobs.id))
        .limit(LIST_LIMIT);
      return c.json({ jobs });
    })
    .post(
      "/admin/relayer-jobs/:id/requeue",
      limitBody(),
      limiter,
      async (c) => {
        requireAdmin(c);
        const id = c.req.param("id");
        if (!Uuid.safeParse(id).success) throw new NotFound();
        const body = await parseBody(c, Requeue);
        const requeued = await c.var.db.transaction(async (tx) => {
          const job = await requeueJob(
            tx,
            id,
            body.resign ? { resign: true, client } : {},
          );
          if (!job) return undefined;
          await audit(tx, {
            actorUserId: c.var.user.id,
            action: "relayer_job.requeued",
            objectType: "relayer_job",
            objectId: job.id,
            meta: { kind: job.kind, resign: body.resign === true },
          });
          return job;
        });
        if (!requeued) {
          const [exists] = await c.var.db
            .select({ id: relayerJobs.id })
            .from(relayerJobs)
            .where(eq(relayerJobs.id, id));
          throw exists ? new ApiError(409, "INVALID_STATUS") : new NotFound();
        }
        return c.json({
          id: requeued.id,
          kind: requeued.kind,
          status: requeued.status,
        });
      },
    )
    .post(
      "/admin/applications/:id/retry-disbursement",
      limitBody(),
      limiter,
      async (c) => {
        requireAdmin(c);
        const id = c.req.param("id");
        if (!Uuid.safeParse(id).success) throw new NotFound();
        const queued = await retryDisbursement(
          { db: c.var.db, clock, client },
          { applicationId: id, adminUserId: c.var.user.id },
        );
        return c.json(queued, 202);
      },
    )
    .post(
      "/admin/withdrawals/:id/retry-burn",
      limitBody(),
      limiter,
      async (c) => {
        requireAdmin(c);
        const id = c.req.param("id");
        if (!Uuid.safeParse(id).success) throw new NotFound();
        const queued = await retryWithdrawalBurn(c.var.db, {
          withdrawalId: id,
          adminUserId: c.var.user.id,
        });
        return c.json(JobQueued.parse(queued), 202);
      },
    );
}
