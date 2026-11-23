import { koperasiPoolAbi } from "@lokartha/shared";
import { desc, eq } from "drizzle-orm";
import { type Address, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { fixedClock } from "../clock";
import { auditLog, fiatLedger, relayerJobs } from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { registerJobHandlers } from "../relayer/register";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  createLoanFlow,
  FLOW_NOW_MS,
  json,
  type LoanFlow,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

interface JobView {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  lastError: string | null;
  txHash: string | null;
  createdAt: string;
}

describe.skipIf(skip)("admin relayer controls", () => {
  let chain: TestChain;
  let flow: LoanFlow;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  beforeEach(async () => {
    await flow.t.reset();
  });
  afterEach(async () => {
    await assertLedgerConsistent(flow.t.db);
  });

  const admin = (method: string, path: string, body?: unknown) =>
    flow.t.call(ADMIN_DID, method, path, body);

  /** The pool's PAUSER (the deployer, the test chain's admin) pauses or unpauses it. */
  async function setPaused(pool: Address, paused: boolean): Promise<void> {
    const wallet = createWalletClient({
      account: privateKeyToAccount(chain.keys.admin),
      chain: defineChain({
        id: chain.deployments.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });
    const hash = await wallet.writeContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: paused ? "pause" : "unpause",
    });
    await flow.clients.public.waitForTransactionReceipt({ hash });
  }

  const agree = (applied: Applied) =>
    flow.t.call(applied.did, "POST", flow.appPath(applied, "/terms"), {
      agree: true,
      askedForOtherFees: false,
    });

  const jobsOf = (kind: string) =>
    flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, kind))
      .orderBy(desc(relayerJobs.createdAt));

  /** Drains until `stopAfter` is handled: the jobs that follow it stay queued. */
  function drainUntil(stopAfter: string): ReturnType<typeof drain> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, fixedClock(FLOW_NOW_MS));
    const stop = new AbortController();
    const inner = handlers.get(stopAfter as never);
    if (!inner) throw new Error(`no handler for ${stopAfter}`);
    handlers.set(stopAfter as never, async (tx, job, receipt) => {
      await inner(tx, job, receipt);
      stop.abort();
    });
    return drain({
      db: flow.t.db,
      clients: flow.clients,
      clock: fixedClock(FLOW_NOW_MS),
      handlers,
      signal: stop.signal,
      receiptPollMs: 50,
    });
  }

  describe("GET /admin/relayer-jobs", () => {
    it("lists jobs for an admin, filtered, without arguments or receipts", async () => {
      const { applied } = await flow.approvedLoan("adm-list");
      const all = await json<{ jobs: JobView[] }>(
        await admin("GET", "/admin/relayer-jobs"),
      );
      expect(all.jobs.length).toBeGreaterThan(3);
      for (const job of all.jobs) {
        expect(Object.keys(job).sort()).toEqual([
          "attempts",
          "createdAt",
          "id",
          "kind",
          "lastError",
          "status",
          "txHash",
        ]);
      }
      // Newest first.
      const times = all.jobs.map((job) => Date.parse(job.createdAt));
      expect(times).toEqual([...times].sort((a, b) => b - a));

      const approves = await json<{ jobs: JobView[] }>(
        await admin("GET", "/admin/relayer-jobs?kind=approve&status=confirmed"),
      );
      expect(approves.jobs.map((job) => [job.kind, job.status])).toEqual([
        ["approve", "confirmed"],
      ]);
      const none = await json<{ jobs: JobView[] }>(
        await admin("GET", "/admin/relayer-jobs?status=failed"),
      );
      expect(none.jobs).toEqual([]);
      const ofApplication = await json<{ jobs: JobView[] }>(
        await admin(
          "GET",
          `/admin/relayer-jobs?applicationId=${applied.applicationId}`,
        ),
      );
      expect(ofApplication.jobs.length).toBeGreaterThan(0);
      expect(
        ofApplication.jobs.every((job) =>
          all.jobs.some((j) => j.id === job.id),
        ),
      ).toBe(true);
    });

    it("is for admins only, and refuses a malformed filter", async () => {
      const { applied } = await flow.approvedLoan("adm-guard");
      for (const did of [applied.did, applied.officerDid, applied.managerDid]) {
        expect(
          (await flow.t.call(did, "GET", "/admin/relayer-jobs")).status,
        ).toBe(404);
      }
      expect(
        (await flow.t.call(null, "GET", "/admin/relayer-jobs")).status,
      ).toBe(401);
      for (const query of [
        "status=nope",
        "kind=nope",
        "applicationId=nope",
        "limit=1",
      ]) {
        expect(
          (await admin("GET", `/admin/relayer-jobs?${query}`)).status,
        ).toBe(400);
      }
    });
  });

  describe("POST /admin/relayer-jobs/:id/requeue", () => {
    it("puts a failed job back in the queue and audits it", async () => {
      const { applied } = await flow.approvedLoan("adm-requeue");
      const [job] = await jobsOf("approve");
      if (!job) throw new Error("no approve job");
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "failed", attempts: 5, lastError: "boom" })
        .where(eq(relayerJobs.id, job.id));
      const response = await admin(
        "POST",
        `/admin/relayer-jobs/${job.id}/requeue`,
        {},
      );
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({
        id: job.id,
        kind: "approve",
        status: "queued",
      });
      const [row] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, job.id));
      expect(row).toMatchObject({
        status: "queued",
        attempts: 0,
        lastError: null,
      });
      const [entry] = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "relayer_job.requeued"));
      expect(entry).toMatchObject({
        objectType: "relayer_job",
        objectId: job.id,
      });
      expect(entry?.actorUserId).toBe(await flow.t.userId(ADMIN_DID));
      expect(applied.applicationId).toBeTruthy();
    });

    it("answers 409 for a job that is not stuck, and for a resign the service refuses", async () => {
      await flow.approvedLoan("adm-requeue-409");
      const [job] = await jobsOf("approve");
      if (!job) throw new Error("no approve job");
      const path = `/admin/relayer-jobs/${job.id}/requeue`;
      // Confirmed: nothing to requeue.
      let response = await admin("POST", path, {});
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
      // Failed, but not a taken nonce: signing it again is not allowed.
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "failed" })
        .where(eq(relayerJobs.id, job.id));
      response = await admin("POST", path, { resign: true });
      expect(response.status).toBe(409);
      expect(
        await flow.t.db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, "relayer_job.requeued")),
      ).toHaveLength(0);
      expect((await admin("POST", path, { resign: "yes" })).status).toBe(400);
    });

    it("is for admins only, and knows its jobs", async () => {
      const { applied } = await flow.approvedLoan("adm-requeue-guard");
      const [job] = await jobsOf("approve");
      if (!job) throw new Error("no approve job");
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "failed" })
        .where(eq(relayerJobs.id, job.id));
      const path = `/admin/relayer-jobs/${job.id}/requeue`;
      expect(
        (await flow.t.call(applied.managerDid, "POST", path, {})).status,
      ).toBe(404);
      expect(
        (await admin("POST", "/admin/relayer-jobs/not-a-uuid/requeue", {}))
          .status,
      ).toBe(404);
      expect(
        (
          await admin(
            "POST",
            "/admin/relayer-jobs/00000000-0000-4000-8000-000000000000/requeue",
            {},
          )
        ).status,
      ).toBe(404);
      const [still] = await jobsOf("approve");
      expect(still?.status).toBe("failed");
    });
  });

  describe("POST /admin/applications/:id/retry-disbursement", () => {
    const retry = (applied: Applied) =>
      admin(
        "POST",
        `/admin/applications/${applied.applicationId}/retry-disbursement`,
      );

    it("queues a reverted disbursement again once the pool is fit, and the loan is paid out", async () => {
      const { applied, principal } = await flow.approvedLoan("adm-retry");
      // Nothing has reverted yet.
      expect((await retry(applied)).status).toBe(409);

      expect((await agree(applied)).status).toBe(202);
      await setPaused(applied.pool, true);
      expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
      const [reverted] = await jobsOf("disburse");
      expect(reverted).toMatchObject({
        status: "reverted",
        lastError: "Paused",
      });
      expect(await flow.dbStatus(applied)).toBe("approved");

      // The pool is still paused: the pre-checks say so, and nothing is queued.
      let response = await retry(applied);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "POOL_PAUSED" });
      expect(await jobsOf("disburse")).toHaveLength(1);

      await setPaused(applied.pool, false);
      response = await retry(applied);
      expect(response.status).toBe(202);
      const queued = await json<{ jobId: string; kind: string }>(response);
      expect(queued.kind).toBe("disburse");
      const [again] = await jobsOf("disburse");
      expect(again).toMatchObject({
        id: queued.jobId,
        status: "queued",
        idempotencyKey: `disburse:${applied.applicationId}:retry:1`,
        args: reverted?.args,
      });
      // One at a time: the retry is on its way.
      expect((await retry(applied)).status).toBe(409);
      const [entry] = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "loan.disbursement_retried"));
      expect(entry).toMatchObject({ objectId: applied.applicationId });

      await flow.drainAll();
      expect(await flow.dbStatus(applied)).toBe("active");
      const me = await json<{ balance: number }>(
        await flow.t.call(applied.did, "GET", "/fiat/me"),
      );
      expect(me.balance).toBe(principal);
    });

    it("queues a reverted burn again before the borrower is credited", async () => {
      const { applied, principal } = await flow.approvedLoan("adm-burn");
      expect((await agree(applied)).status).toBe(202);
      // Everything up to the disbursement; the burn is left queued.
      await drainUntil("disburse");
      expect(await flow.dbStatus(applied)).toBe("active");
      const [burn] = await jobsOf("burnFrom");
      expect(burn?.status).toBe("queued");
      // A burn still on its way is not retried.
      expect((await retry(applied)).status).toBe(409);

      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "reverted", lastError: "TransactionReverted" })
        .where(eq(relayerJobs.id, burn?.id ?? ""));
      const response = await retry(applied);
      expect(response.status).toBe(202);
      expect(await json(response)).toMatchObject({ kind: "burnFrom" });
      const [again] = await jobsOf("burnFrom");
      expect(again).toMatchObject({
        status: "queued",
        sender: "bridge",
        idempotencyKey: `burn:${applied.applicationId}:retry:1`,
        args: burn?.args,
      });

      await flow.drainAll();
      const me = await json<{ balance: number }>(
        await flow.t.call(applied.did, "GET", "/fiat/me"),
      );
      expect(me.balance).toBe(principal);
      // Credited now: there is nothing left to retry.
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "reverted" })
        .where(eq(relayerJobs.id, again?.id ?? ""));
      expect((await retry(applied)).status).toBe(409);
      expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(3);
    });

    it("answers 409 for any other status, 404 for strangers and unknown applications", async () => {
      const setup = await flow.provision("adm-retry-guard");
      const applied = await flow.apply(setup, "adm-retry-guard");
      expect(applied.applicationId).toBeTruthy();
      // `submitted`: neither a disbursement nor a burn to retry.
      const response = await retry(applied);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
      for (const did of [applied.did, applied.managerDid]) {
        expect(
          (
            await flow.t.call(
              did,
              "POST",
              `/admin/applications/${applied.applicationId}/retry-disbursement`,
            )
          ).status,
        ).toBe(404);
      }
      expect(
        (
          await admin(
            "POST",
            "/admin/applications/00000000-0000-4000-8000-000000000000/retry-disbursement",
          )
        ).status,
      ).toBe(404);
      expect(
        (await admin("POST", "/admin/applications/nope/retry-disbursement"))
          .status,
      ).toBe(404);
    });
  });

  describe("GET /applications/:id/onchain", () => {
    it("shows the application's jobs, newest first, to its borrower and its staff only", async () => {
      const { applied } = await flow.approvedLoan("adm-onchain");
      const other = await flow.apply(
        await flow.provision("adm-onchain-other"),
        "adm-onchain-other",
      );
      const path = flow.appPath(applied, "/onchain");
      const own = await flow.t.call(applied.did, "GET", path);
      expect(own.status).toBe(200);
      const { jobs } = await json<{
        jobs: { kind: string; status: string; txHash: string | null }[];
      }>(own);
      expect(jobs.map((job) => Object.keys(job).sort())).toEqual(
        jobs.map(() => ["kind", "status", "txHash"]),
      );
      const kinds = jobs.map((job) => job.kind);
      expect(kinds[0]).toBe("approve");
      expect(kinds).toEqual(
        expect.arrayContaining(["submit", "record", "startReview", "approve"]),
      );
      expect(jobs.every((job) => job.status === "confirmed")).toBe(true);
      expect(
        jobs.every((job) => /^0x[0-9a-f]{64}$/.test(job.txHash ?? "")),
      ).toBe(true);
      for (const did of [
        applied.officerDid,
        applied.managerDid,
        applied.supervisorDid,
      ]) {
        expect((await flow.t.call(did, "GET", path)).status).toBe(200);
      }
      // Another borrower, staff of another koperasi, an admin who is neither, and nobody.
      for (const did of [other.did, other.officerDid]) {
        expect((await flow.t.call(did, "GET", path)).status).toBe(404);
      }
      expect((await flow.t.call(null, "GET", path)).status).toBe(401);
      expect(
        (await flow.t.call(applied.did, "GET", "/applications/nope/onchain"))
          .status,
      ).toBe(404);
    });
  });
});
