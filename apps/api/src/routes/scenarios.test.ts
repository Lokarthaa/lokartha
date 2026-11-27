import { HeldDepositResult, RogueOperatorResult } from "@lokartha/shared";
import { count, eq } from "drizzle-orm";
import {
  BaseError,
  ContractFunctionZeroDataError,
  zeroAddress,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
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
import {
  createLoanFlow,
  json,
  type LoanFlow,
  type PoolSetup,
} from "../test/loan-flow";
import { poolPauser } from "../test/pool-pause";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const WARUNG = "did:privy:warung";
/** What the stubbed chain reader answers: an off-ramp and a payout account, zero cash. */
const STUB_READS: Record<string, unknown> = {
  offRamp: zeroAddress,
  withdrawalAccountRef: zeroHash,
};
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
    /** Every figure the scenario must leave as it found it. */
    const snapshotOf = async (setup: PoolSetup) => ({
      jobs: await jobCount(),
      balance: await flow.tokenBalance(setup.pool),
      idle: await flow.idleCash(setup.pool),
      block: await flow.clients.public.getBlockNumber({ cacheTime: 0 }),
    });
    const rogue = async (setup: PoolSetup) => {
      const response = await flow.t.call(ADMIN_DID, "POST", ROGUE, {
        koperasiId: setup.koperasiId,
      });
      expect(response.status).toBe(200);
      return RogueOperatorResult.parse(await response.json()).attempts;
    };

    it("shows each real guard of the pool refusing the relayer key, and changes nothing", async () => {
      // A funded pool, real signers, and a loan in review.
      const setup = await funded();
      const applied = await flow.apply(setup, "scn-review");
      await flow.scored(applied);
      await flow.reviewed(applied);
      expect(await flow.dbStatus(applied)).toBe("under_review");
      const before = await snapshotOf(setup);

      const attempts = await rogue(setup);
      expect(attempts).toEqual([
        {
          attempt: "disburse_unapproved",
          subject: "under_review_loan",
          reverted: true,
          error: "InvalidStatus",
          detail: "UnderReview",
          expected: true,
        },
        {
          attempt: "redirect_offramp_to_relayer",
          subject: "registered_signers",
          reverted: true,
          error: "InvalidSignature",
          detail: null,
          expected: true,
          offRampIsRelayer: false,
        },
        {
          attempt: "withdraw_forged_signatures",
          subject: "registered_signers, pool_cash",
          reverted: true,
          error: "InvalidSignature",
          detail: null,
          expected: true,
        },
        {
          attempt: "withdraw_officer_as_manager",
          subject: "registered_signers, pool_cash",
          reverted: true,
          error: "WrongSignerRole",
          detail: null,
          expected: true,
        },
        {
          attempt: "withdraw_without_supervisor",
          subject: "registered_signers, pool_cash",
          reverted: true,
          error: "ApprovalCountMismatch",
          detail: null,
          expected: true,
        },
      ]);
      // No address of a signer or of the pool is in the answer.
      const text = JSON.stringify(attempts).toLowerCase();
      const signers = [setup.officerKey, setup.managerKey, setup.supervisorKey];
      for (const address of [
        setup.pool,
        setup.governance,
        ...signers.map((key) => privateKeyToAccount(key).address),
      ]) {
        expect(text).not.toContain(address.toLowerCase());
      }

      // Nothing was queued, sent or moved.
      expect(await snapshotOf(setup)).toEqual(before);
      expect(await auditCount("scenario.rogue_operator")).toBe(1);
    });

    it("labels what it could not reach: no loan, an empty pool", async () => {
      const setup = await flow.provision(`scn-empty-${++counter}`);
      const attempts = await rogue(setup);
      expect(attempts.map((a) => [a.attempt, a.subject, a.error])).toEqual([
        ["disburse_unapproved", "no_loan", "InvalidStatus"],
        [
          "redirect_offramp_to_relayer",
          "registered_signers",
          "InvalidSignature",
        ],
        [
          "withdraw_forged_signatures",
          "registered_signers, empty_pool",
          "ZeroAmount",
        ],
        [
          "withdraw_officer_as_manager",
          "registered_signers, empty_pool",
          "ZeroAmount",
        ],
        [
          "withdraw_without_supervisor",
          "registered_signers, empty_pool",
          "ZeroAmount",
        ],
      ]);
      expect(attempts[0]).toMatchObject({ detail: "None", expected: true });
      // A refusal by anything but the guard is reported as such, not as a demonstration.
      expect(attempts.slice(2).map((a) => a.expected)).toEqual([
        false,
        false,
        false,
      ]);
    });

    it("reports a refusal by the pause as it is, not as the guard", async () => {
      const setup = await funded();
      await poolPauser(chain, flow.clients.public).pause(setup.pool);
      const attempts = await rogue(setup);
      const pooled = attempts.filter(
        (a) => a.attempt !== "redirect_offramp_to_relayer",
      );
      expect(pooled.map((a) => [a.error, a.expected])).toEqual([
        ["Paused", false],
        ["Paused", false],
        ["Paused", false],
        ["Paused", false],
      ]);
    });

    it("answers 500 INTERNAL and logs an error for an address without code", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});
      const stub = {
        getBlock: async () => ({ number: 1n, timestamp: 1_000n }),
        readContract: async ({ functionName }: { functionName: string }) =>
          STUB_READS[functionName] ?? 0n,
        simulateContract: async () => {
          throw new BaseError("call failed", {
            cause: new ContractFunctionZeroDataError({ functionName: "x" }),
          });
        },
      };
      const t = await testApp(
        { allowSimClock: true, chain: flow.chainConfig },
        undefined,
        undefined,
        { client: stub as never },
      );
      try {
        const koperasi = await seedKoperasi(t, "scn-nocode");
        await seedPool(t, koperasi.koperasiId);
        const response = await t.call(ADMIN_DID, "POST", ROGUE, {
          koperasiId: koperasi.koperasiId,
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "INTERNAL" });
        expect(error).toHaveBeenCalledWith("rogue_operator_unusable_result", {
          koperasiId: koperasi.koperasiId,
          attempts:
            "disburse_unapproved,redirect_offramp_to_relayer,withdraw_forged_signatures,withdraw_officer_as_manager,withdraw_without_supervisor",
        });
      } finally {
        await t.close();
      }
    });

    it("answers 500 and logs when the node fails with something that is no revert", async () => {
      const info = vi.spyOn(logger, "info").mockImplementation(() => {});
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});
      const stub = {
        getBlock: async () => ({ number: 1n, timestamp: 1_000n }),
        readContract: async ({ functionName }: { functionName: string }) =>
          STUB_READS[functionName] ?? 0n,
        simulateContract: async () => {
          throw new BaseError("the node is down");
        },
      };
      const t = await testApp(
        { allowSimClock: true, chain: flow.chainConfig },
        undefined,
        undefined,
        { client: stub as never },
      );
      try {
        const koperasi = await seedKoperasi(t, "scn-down");
        await seedPool(t, koperasi.koperasiId);
        const response = await t.call(ADMIN_DID, "POST", ROGUE, {
          koperasiId: koperasi.koperasiId,
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "INTERNAL" });
        // Not a call that "went through": the failure itself is logged.
        expect(info).toHaveBeenCalledWith("unhandled_error", {
          name: "BaseError",
        });
        expect(error).not.toHaveBeenCalledWith(
          "rogue_operator_unusable_result",
          expect.anything(),
        );
        expect(
          await t.db
            .select()
            .from(auditLog)
            .where(eq(auditLog.action, "scenario.rogue_operator")),
        ).toEqual([]);
      } finally {
        await t.close();
      }
    });

    it("answers 500 when a call would have gone through", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});
      const stub = {
        getBlock: async () => ({ number: 1n, timestamp: 1_000n }),
        readContract: async ({ functionName }: { functionName: string }) =>
          STUB_READS[functionName] ?? 0n,
        simulateContract: async () => ({}),
      };
      const t = await testApp(
        { allowSimClock: true, chain: flow.chainConfig },
        undefined,
        undefined,
        { client: stub as never },
      );
      try {
        const koperasi = await seedKoperasi(t, "scn-open");
        await seedPool(t, koperasi.koperasiId);
        const response = await t.call(ADMIN_DID, "POST", ROGUE, {
          koperasiId: koperasi.koperasiId,
        });
        expect(response.status).toBe(500);
        expect(error).toHaveBeenCalledWith(
          "rogue_operator_unusable_result",
          expect.objectContaining({ koperasiId: koperasi.koperasiId }),
        );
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
