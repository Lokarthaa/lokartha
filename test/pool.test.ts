import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  CHAIN_A,
  CHAIN_B,
  factoryEvent,
  GOV,
  OFFRAMP,
  POOL,
  poolCreated,
  poolEvent,
  poolId,
  REF,
  run,
  STRANGER,
  transfer,
  ZERO,
} from "./helpers.ts";

describe("pool registry", () => {
  it("creates Koperasi, Pool, Governance and ChainState from PoolCreated", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [poolCreated({ block: 7, ts: 1_700_000_100 })]);

    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool).toMatchObject({
      chainId: CHAIN_A,
      address: POOL,
      koperasiRef: REF,
      governance: GOV,
      cash: 0n,
      paused: false,
      activeLoans: 0,
      outstandingPrincipal: 0n,
      createdAtBlock: 7n,
      createdAtTimestamp: 1_700_000_100n,
    });
    expect(pool).not.toHaveProperty("globalPaused");
    expect(
      await indexer.Koperasi.getOrThrow(`${CHAIN_A}-${REF}`),
    ).toMatchObject({ pool_id: poolId(), koperasiRef: REF });
    expect(
      await indexer.Governance.getOrThrow(`${CHAIN_A}-${GOV}`),
    ).toMatchObject({ pool_id: poolId() });
    const registered = (name: "KoperasiPool" | "PoolGovernance") =>
      indexer.chains[CHAIN_A]?.[name].addresses.map((a) => a.toLowerCase());
    expect(registered("KoperasiPool")).toContain(POOL);
    expect(registered("PoolGovernance")).toContain(GOV);
  });

  it("tracks the pool's own pause flag apart from the global one", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      poolEvent("PoolPaused", { by: STRANGER }),
    ]);
    expect((await indexer.Pool.getOrThrow(poolId())).paused).toBe(true);

    await run(indexer, [
      factoryEvent("GlobalPaused", { by: STRANGER }, { block: 2 }),
    ]);
    const state = await indexer.ChainState.getOrThrow(String(CHAIN_A));
    expect(state.globalPaused).toBe(true);
    expect((await indexer.Pool.getOrThrow(poolId())).paused).toBe(true);

    await run(indexer, [
      poolEvent("PoolUnpaused", { by: STRANGER }, { block: 3 }),
    ]);
    // A global pause stays in force but is not copied onto the pool.
    expect((await indexer.Pool.getOrThrow(poolId())).paused).toBe(false);
    expect(
      (await indexer.ChainState.getOrThrow(String(CHAIN_A))).globalPaused,
    ).toBe(true);

    await run(indexer, [
      factoryEvent("GlobalUnpaused", { by: STRANGER }, { block: 4 }),
    ]);
    expect(
      (await indexer.ChainState.getOrThrow(String(CHAIN_A))).globalPaused,
    ).toBe(false);
  });

  it("records the factory address from any factory event", async () => {
    const events = [
      factoryEvent("GlobalPaused", { by: STRANGER }),
      factoryEvent("GlobalUnpaused", { by: STRANGER }),
      factoryEvent("ScorerSet", { previous: STRANGER, current: STRANGER }),
    ];
    for (const event of events) {
      const indexer = createTestIndexer();
      await run(indexer, [event]);
      expect(
        (await indexer.ChainState.getOrThrow(String(CHAIN_A))).factory,
      ).toMatch(/^0x[0-9a-f]{40}$/);
    }
  });

  it("keeps the global pause per chain", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [factoryEvent("GlobalPaused", { by: STRANGER })]);
    expect(await indexer.ChainState.get(String(CHAIN_B))).toBeUndefined();
    expect(
      (await indexer.ChainState.getOrThrow(String(CHAIN_A))).globalPaused,
    ).toBe(true);
  });
});

describe("pool cash", () => {
  it("follows MockIDRX transfers in and out of known pools only", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      transfer(ZERO, POOL, 5_000_000n), // bridge mint
      transfer(POOL, OFFRAMP, 1_000_000n), // disbursement
      transfer(ZERO, POOL, 550_000n), // repayment mint
      transfer(POOL, STRANGER, 10_000n), // fee
      transfer(STRANGER, OFFRAMP, 777n), // unrelated
      transfer(OFFRAMP, ZERO, 1_000n), // burn of a non-pool holder
    ]);
    expect((await indexer.Pool.getOrThrow(poolId())).cash).toBe(4_540_000n);
  });

  it("is not derived from Funded or other amount events", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      poolEvent("Funded", {
        amount: 3_000n,
        ref: `0x${"01".padStart(64, "0")}`,
      }),
    ]);
    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool.cash).toBe(0n);
    expect(pool.totalFunded).toBe(3_000n);
  });

  it("ignores transfers of an unknown address and creates no pool", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [transfer(ZERO, POOL, 10n)]);
    expect(await indexer.Pool.getAll()).toEqual([]);
    expect(await indexer.PoolDailySnapshot.getAll()).toEqual([]);
  });
});

describe("multi-chain safety", () => {
  it("keeps the same pool address on two chains apart", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [poolCreated(), transfer(ZERO, POOL, 100n)], CHAIN_A);
    await run(indexer, [poolCreated(), transfer(ZERO, POOL, 900n)], CHAIN_B);

    const a = await indexer.Pool.getOrThrow(poolId(CHAIN_A));
    const b = await indexer.Pool.getOrThrow(poolId(CHAIN_B));
    expect([a.cash, b.cash]).toEqual([100n, 900n]);
    expect([a.chainId, b.chainId]).toEqual([CHAIN_A, CHAIN_B]);
    expect(await indexer.Koperasi.getAll()).toHaveLength(2);
    expect(await indexer.PoolDailySnapshot.getAll()).toHaveLength(2);
  });

  it("does not crash when a child event precedes PoolCreated in a block", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolEvent("LoanSubmitted", {
        loanId: `0x${"21".padStart(64, "0")}`,
        applicationCommitment: `0x${"31".padStart(64, "0")}`,
        consentCommitment: `0x${"32".padStart(64, "0")}`,
      }),
      poolCreated(),
    ]);
    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool.koperasiRef).toBe(REF);
    expect(pool.governance).toBe(GOV);
    const loans = await indexer.Loan.getAll();
    expect(loans).toHaveLength(1);
    expect(loans[0]?.status).toBe("submitted");
  });

  it("keeps counters when PoolCreated arrives after pool events", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolEvent("Funded", { amount: 50n, ref: `0x${"01".padStart(64, "0")}` }),
      poolCreated(),
    ]);
    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool.totalFunded).toBe(50n);
    expect(pool.governance).toBe(GOV);
  });
});
