import {
  HeldDepositResult,
  koperasiPoolAbi,
  RogueOperatorResult,
} from "@lokartha/shared";
import { count, eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { auditLog, fiatDeposits, relayerJobs } from "../db/schema";
import { logger } from "../logger";
import { ADMIN_DID, seedKoperasi, seedPool, testApp } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { createLoanFlow, json, type LoanFlow } from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const WARUNG = "did:privy:warung";
const HELD = "/admin/scenarios/held-deposit";
const ROGUE = "/admin/scenarios/rogue-operator";

describe("the demo scenarios with the simulated clock off", () => {
  it.each([
    [HELD, { koperasiId: crypto.randomUUID(), amount: 1_000_000 }],
    [ROGUE, { koperasiId: crypto.randomUUID() }],
  ])("answer an admin of %s with 404 SCENARIO_DISABLED", async (path, body) => {
    // Once with no simulated clock at all, once with one the config does not allow.
    for (const options of [{ simClock: false }, {}]) {
      const t = await testApp({}, undefined, undefined, options);
      try {
        const admin = await t.call(ADMIN_DID, "POST", path, body);
        expect(admin.status).toBe(404);
        expect(await admin.json()).toEqual({ error: "SCENARIO_DISABLED" });
        const other = await t.call(WARUNG, "POST", path, body);
        expect(other.status).toBe(404);
        expect(await other.json()).toEqual({ error: "NOT_FOUND" });
        expect((await t.call(null, "POST", path, body)).status).toBe(401);
      } finally {
        await t.close();
      }
    }
  });
});

describe.skipIf(skip)("the demo scenarios", { timeout: 120_000 }, () => {
  let chain: TestChain;
  let flow: LoanFlow;
  let counter = 0;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain, { allowSimClock: true });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  // Advancing days moves the chain's clock too: each test gets the chain as it was.
  let snapshot: unknown;
  const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      flow.clients.public.request as unknown as (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });
  beforeEach(async () => {
    snapshot = await chainRpc("evm_snapshot", []);
    await flow.t.reset();
  });
  afterEach(async () => {
    await chainRpc("evm_revert", [snapshot]);
    vi.restoreAllMocks();
  });

  const funded = async () => {
    const setup = await flow.provision(`scn-${++counter}`);
    await flow.deposit(setup, 100_000_000, `scn-cash-${counter}`);
    return setup;
  };
  const jobCount = async (): Promise<number> => {
    const [row] = await flow.t.db.select({ n: count() }).from(relayerJobs);
    return row?.n ?? 0;
  };
  const auditCount = async (action: string): Promise<number> => {
    const [row] = await flow.t.db
      .select({ n: count() })
      .from(auditLog)
      .where(eq(auditLog.action, action));
    return row?.n ?? 0;
  };

  describe("held deposit", () => {
    it("records a deposit nobody settles, and a sim day later opens deposit_held", async () => {
      const setup = await funded();
      const response = await flow.t.call(ADMIN_DID, "POST", HELD, {
        koperasiId: setup.koperasiId,
        amount: 2_000_000,
      });
      expect(response.status).toBe(201);
      const { depositId, note } = HeldDepositResult.parse(
        await response.json(),
      );
      expect(note).toContain("hari simulasi");
      const [deposit] = await flow.t.db
        .select()
        .from(fiatDeposits)
        .where(eq(fiatDeposits.id, depositId));
      expect(deposit).toMatchObject({
        koperasiId: setup.koperasiId,
        amount: 2_000_000,
        status: "pending",
        settleJobId: null,
      });
      expect(deposit?.ref).toMatch(/^scenario-held-[0-9a-f-]{36}$/);
      expect(await auditCount("scenario.held_deposit")).toBe(1);

      const advanced = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/sim/advance?runDay=true",
        { days: 2 },
      );
      expect(advanced.status).toBe(200);
      const listed = await flow.t.call(
        ADMIN_DID,
        "GET",
        `/admin/reconciliation?koperasiId=${setup.koperasiId}`,
      );
      const { alarms } = await json<{
        alarms: {
          kind: string;
          amount: number;
          details: { depositId: string };
        }[];
      }>(listed);
      expect(alarms).toHaveLength(1);
      expect(alarms[0]).toMatchObject({
        kind: "deposit_held",
        amount: 2_000_000,
        details: { depositId },
      });
    });

    it("records two scenarios as two deposits", async () => {
      const setup = await funded();
      const ids = new Set<string>();
      for (let i = 0; i < 2; i++) {
        const response = await flow.t.call(ADMIN_DID, "POST", HELD, {
          koperasiId: setup.koperasiId,
          amount: 1_000,
        });
        expect(response.status).toBe(201);
        ids.add(HeldDepositResult.parse(await response.json()).depositId);
      }
      expect(ids.size).toBe(2);
    });

    it("refuses a koperasi without a pool, an unknown one and a bad amount", async () => {
      const bare = await seedKoperasi(flow.t, "scn-bare");
      const noPool = await flow.t.call(ADMIN_DID, "POST", HELD, {
        koperasiId: bare.koperasiId,
        amount: 1_000,
      });
      expect(noPool.status).toBe(409);
      expect(await noPool.json()).toEqual({ error: "POOL_NOT_READY" });
      const unknown = await flow.t.call(ADMIN_DID, "POST", HELD, {
        koperasiId: crypto.randomUUID(),
        amount: 1_000,
      });
      expect(unknown.status).toBe(404);
      for (const amount of [0, -1, 1.5, 1_000_000_000_001]) {
        const bad = await flow.t.call(ADMIN_DID, "POST", HELD, {
          koperasiId: bare.koperasiId,
          amount,
        });
        expect(bad.status).toBe(400);
      }
      expect(await auditCount("scenario.held_deposit")).toBe(0);
    });

    it("answers 404 to anyone but an admin, a manager included", async () => {
      const setup = await funded();
      const response = await flow.t.call(setup.managerDid, "POST", HELD, {
        koperasiId: setup.koperasiId,
        amount: 1_000,
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "NOT_FOUND" });
    });
  });

  describe("rogue operator", () => {
    it("shows the pool refusing every call the relayer key tries, and changes nothing", async () => {
      const setup = await funded();
      const jobsBefore = await jobCount();
      const balanceBefore = await flow.tokenBalance(setup.pool);
      const idleBefore = await flow.idleCash(setup.pool);
      const blockBefore = await flow.clients.public.getBlockNumber({
        cacheTime: 0,
      });

      const response = await flow.t.call(ADMIN_DID, "POST", ROGUE, {
        koperasiId: setup.koperasiId,
      });
      expect(response.status).toBe(200);
      const { attempts } = RogueOperatorResult.parse(await response.json());
      expect(attempts).toEqual([
        {
          attempt: "disburse_without_approval",
          reverted: true,
          error: "InvalidStatus",
        },
        {
          attempt: "approve_with_forged_officer",
          reverted: true,
          error: "InvalidStatus",
        },
        {
          attempt: "withdraw_with_unknown_signer_twice",
          reverted: true,
          error: "SignerNotRegistered",
        },
        {
          attempt: "withdraw_without_supervisor",
          reverted: true,
          error: "ApprovalCountMismatch",
        },
        {
          attempt: "execute_unknown_withdrawal",
          reverted: true,
          error: "WithdrawalNotPending",
        },
      ]);

      // Nothing was queued, sent or moved.
      expect(await jobCount()).toBe(jobsBefore);
      expect(await flow.tokenBalance(setup.pool)).toBe(balanceBefore);
      expect(await flow.idleCash(setup.pool)).toBe(idleBefore);
      expect(await flow.clients.public.getBlockNumber({ cacheTime: 0 })).toBe(
        blockBefore,
      );
      expect(await auditCount("scenario.rogue_operator")).toBe(1);
      // The pool is still the one the scenario read.
      expect(
        await flow.clients.public.readContract({
          address: setup.pool,
          abi: koperasiPoolAbi,
          functionName: "outstandingPrincipal",
        }),
      ).toBe(0n);
    });

    it("answers 500 INTERNAL and logs an error when a call would succeed", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});
      // A node that lets every call through, as a pool that refused nothing would.
      const t = await testApp(
        { allowSimClock: true, chain: flow.chainConfig },
        undefined,
        undefined,
        { client: { simulateContract: async () => ({}) } as never },
      );
      try {
        const koperasi = await seedKoperasi(t, "scn-open");
        await seedPool(t, koperasi.koperasiId);
        const response = await t.call(ADMIN_DID, "POST", ROGUE, {
          koperasiId: koperasi.koperasiId,
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "INTERNAL" });
        expect(error).toHaveBeenCalledWith("rogue_operator_call_not_refused", {
          koperasiId: koperasi.koperasiId,
          notRefused:
            "disburse_without_approval,approve_with_forged_officer,withdraw_with_unknown_signer_twice,withdraw_without_supervisor,execute_unknown_withdrawal",
        });
      } finally {
        await t.close();
      }
    });

    it("refuses a koperasi without a pool and an unknown one", async () => {
      const bare = await seedKoperasi(flow.t, "scn-rogue-bare");
      const noPool = await flow.t.call(ADMIN_DID, "POST", ROGUE, {
        koperasiId: bare.koperasiId,
      });
      expect(noPool.status).toBe(409);
      expect(await noPool.json()).toEqual({ error: "POOL_NOT_READY" });
      const unknown = await flow.t.call(ADMIN_DID, "POST", ROGUE, {
        koperasiId: crypto.randomUUID(),
      });
      expect(unknown.status).toBe(404);
      expect(await auditCount("scenario.rogue_operator")).toBe(0);
    });

    it("answers 404 to anyone but an admin", async () => {
      const setup = await funded();
      const response = await flow.t.call(setup.supervisorDid, "POST", ROGUE, {
        koperasiId: setup.koperasiId,
      });
      expect(response.status).toBe(404);
    });
  });
});
