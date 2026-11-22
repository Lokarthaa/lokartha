import { eq } from "drizzle-orm";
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
import { type Context, Router } from "../router";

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

export const relayerJobRoutes = new Router().get(
  "/relayer-jobs/:id",
  async (c) => {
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
  },
);
