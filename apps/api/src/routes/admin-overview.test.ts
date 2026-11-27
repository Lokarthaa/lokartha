import { KoperasiOverview, ReconciliationRunResult } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fiatDeposits } from "../db/schema";
import { ADMIN_DID, seedKoperasi } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { createLoanFlow, json, type LoanFlow } from "../test/loan-flow";
import { poolPauser } from "../test/pool-pause";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const UNITS = 100n;
const DAY_MS = 86_400_000;

describe.skipIf(skip)(
  "GET /admin/koperasi/overview",
  { timeout: 120_000 },
  () => {
    let chain: TestChain;
    let flow: LoanFlow;

    beforeAll(async () => {
      chain = await testChain();
      flow = await createLoanFlow(chain, { allowSimClock: true });
    });
    afterAll(async () => {
      await Promise.all([chain.stop(), flow.t.close()]);
    });
    beforeEach(async () => {
      await flow.t.reset();
    });

    const overview = async (): Promise<KoperasiOverview> => {
      const response = await flow.t.call(
        ADMIN_DID,
        "GET",
        "/admin/koperasi/overview",
      );
      expect(response.status).toBe(200);
      return KoperasiOverview.parse(await response.json());
    };

    it("counts the pools and the loans as the database and the chain hold them", async () => {
      const { applied, principal } = await flow.activeLoan("ov-pool");
      const bare = await seedKoperasi(flow.t, "ov-bare");

      const before = await overview();
      expect(before.blockNumber).toMatch(/^\d+$/);
      expect(before.koperasi).toHaveLength(2);
      const pooled = before.koperasi.find((k) => k.id === applied.koperasiId);
      const empty = before.koperasi.find((k) => k.id === bare.koperasiId);

      const idle = await flow.idleCash(applied.pool);
      expect(pooled).toEqual({
        id: applied.koperasiId,
        name: "Koperasi ov-pool",
        hasPool: true,
        paused: false,
        globalPaused: false,
        idleCash: Number(idle / UNITS),
        idleCashUnits: idle.toString(),
        outstandingPrincipal: principal,
        outstandingPrincipalUnits: (BigInt(principal) * UNITS).toString(),
        loans: { active: 1 },
        openAlarms: 0,
        lastReconciliation: null,
      });
      expect(empty).toEqual({
        id: bare.koperasiId,
        name: "Koperasi ov-bare",
        hasPool: false,
        paused: null,
        globalPaused: null,
        idleCash: null,
        idleCashUnits: null,
        outstandingPrincipal: null,
        outstandingPrincipalUnits: null,
        loans: {},
        openAlarms: 0,
        lastReconciliation: null,
      });

      // After a reconciliation the overview shows the run.
      const run = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/reconciliation/run",
        {},
      );
      expect(run.status).toBe(200);
      const { runs } = ReconciliationRunResult.parse(await run.json());
      expect(runs).toHaveLength(1);
      const after = await overview();
      expect(
        after.koperasi.find((k) => k.id === applied.koperasiId),
      ).toMatchObject({
        lastReconciliation: { status: "ok", simDay: runs[0]?.simDay },
      });
    });

    it("counts an open alarm and shows the pool's pause flag", async () => {
      const { applied } = await flow.activeLoan("ov-alarm");
      // A deposit the bank recorded days ago and nobody settled.
      const recorded = await flow.t.call(
        applied.managerDid,
        "POST",
        `/fiat/koperasi/${applied.koperasiId}/deposits`,
        { amount: 1_000_000, ref: "ov-held" },
      );
      expect(recorded.status).toBe(201);
      const { id } = await json<{ id: string }>(recorded);
      await flow.t.admin
        .update(fiatDeposits)
        .set({ recordedSimAt: new Date(flow.t.clock.nowMs() - 3 * DAY_MS) })
        .where(eq(fiatDeposits.id, id));
      expect(
        (await flow.t.call(ADMIN_DID, "POST", "/admin/reconciliation/run", {}))
          .status,
      ).toBe(200);
      const item = (await overview()).koperasi[0];
      expect(item).toMatchObject({
        openAlarms: 1,
        lastReconciliation: { status: "mismatch" },
        paused: false,
        globalPaused: false,
      });
      await poolPauser(chain, flow.clients.public).pause(applied.pool);
      expect((await overview()).koperasi[0]).toMatchObject({
        paused: true,
        globalPaused: false,
      });
    });

    it("answers 404 to anyone but an admin and 401 without a token", async () => {
      const stranger = await flow.t.call(
        "did:privy:warung",
        "GET",
        "/admin/koperasi/overview",
      );
      expect(stranger.status).toBe(404);
      expect(await stranger.json()).toEqual({ error: "NOT_FOUND" });
      expect(
        (await flow.t.call(null, "GET", "/admin/koperasi/overview")).status,
      ).toBe(401);
    });

    it("lists nothing, and reads no block, before any koperasi exists", async () => {
      expect(await overview()).toEqual({ blockNumber: null, koperasi: [] });
    });
  },
);
