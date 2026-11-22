import { desc, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import {
  requireBorrowerOf,
  requireKoperasiRole,
  requireStaffOf,
} from "../auth/guards";
import { relayerJobs } from "../db/schema";
import { NotFound } from "../errors";
import type { JobRow } from "../relayer/jobs";

const Uuid = z.uuid();
const STAFF = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const;

/**
 * Who may see a job: an admin, the borrower who owns its application, staff
 * of that application's koperasi, or staff of the koperasi a koperasi-scoped
 * job belongs to. The guards throw `NotFound` for "no", so the first one that
 * does not is enough.
 */
async function mayView(c: Context<AppEnv>, job: JobRow): Promise<boolean> {
  if (c.var.user.isAdmin) return true;
  const checks: (() => Promise<unknown>)[] = [];
  const { applicationId, koperasiId } = job;
  if (applicationId) {
    checks.push(() => requireBorrowerOf(c, applicationId));
    checks.push(() => requireStaffOf(c, applicationId, STAFF));
  }
  if (koperasiId) checks.push(() => requireKoperasiRole(c, koperasiId, STAFF));
  for (const check of checks) {
    try {
      await check();
      return true;
    } catch (error) {
      if (!(error instanceof NotFound)) throw error;
    }
  }
  return false;
}

export const relayerJobRoutes = new Hono<AppEnv>()
  .get("/applications/:id/onchain", async (c) => {
    const id = c.req.param("id");
    // The borrower who owns the application, or staff of its koperasi.
    try {
      await requireBorrowerOf(c, id);
    } catch (error) {
      if (!(error instanceof NotFound)) throw error;
      await requireStaffOf(c, id, STAFF);
    }
    const jobs = await c.var.db
      .select({
        kind: relayerJobs.kind,
        status: relayerJobs.status,
        txHash: relayerJobs.txHash,
      })
      .from(relayerJobs)
      .where(eq(relayerJobs.applicationId, id))
      .orderBy(desc(relayerJobs.createdAt), desc(relayerJobs.id));
    return c.json({ jobs });
  })
  .get("/relayer-jobs/:id", async (c) => {
    const id = c.req.param("id");
    if (!Uuid.safeParse(id).success) throw new NotFound();
    const [job] = await c.var.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, id));
    if (!job || !(await mayView(c, job))) throw new NotFound();
    // Never the arguments or the receipt: only what a client needs to poll.
    return c.json({
      id: job.id,
      kind: job.kind,
      status: job.status,
      txHash: job.txHash,
      lastError: job.lastError,
    });
  });
