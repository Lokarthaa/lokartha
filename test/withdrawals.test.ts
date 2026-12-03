import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  bytes32,
  CHAIN_A,
  govEvent,
  OFFRAMP,
  POOL,
  poolCreated,
  poolEvent,
  poolId,
  run,
  STRANGER,
  T0,
  transfer,
  ZERO,
} from "./helpers.ts";

const REQ = bytes32(0x77);
const ACCOUNT = bytes32(0xacc1);
const wid = `${CHAIN_A}-${POOL}-${REQ}`;

const setup = () => [
  poolCreated(),
  govEvent("OffRampSet", { offRamp: OFFRAMP }),
  transfer(ZERO, POOL, 5_000n),
];
const request = (o = {}) =>
  poolEvent(
    "WithdrawalRequested",
    {
      requestId: REQ,
      amount: 2_000n,
      accountRef: ACCOUNT,
      executableAt: BigInt(T0 + 300),
    },
    o,
  );

describe("withdrawals", () => {
  it("requests then executes", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [...setup(), request({ block: 2 })]);
    expect(await indexer.Withdrawal.getOrThrow(wid)).toMatchObject({
      chainId: CHAIN_A,
      pool_id: poolId(),
      requestId: REQ,
      status: "requested",
      amount: 2_000n,
      accountRef: ACCOUNT,
      executableAt: BigInt(T0 + 300),
      offRamp: OFFRAMP,
    });
    // The tokens stay in the pool until execution, so cash does not move yet.
    expect(await indexer.Pool.getOrThrow(poolId())).toMatchObject({
      cash: 5_000n,
      pendingWithdrawals: 2_000n,
      idleCash: 3_000n,
    });

    await run(indexer, [
      poolEvent(
        "WithdrawalExecuted",
        { requestId: REQ, amount: 2_000n, offRamp: OFFRAMP },
        { block: 3, ts: T0 + 400 },
      ),
      transfer(POOL, OFFRAMP, 2_000n, { block: 3, ts: T0 + 400 }),
    ]);
    expect(await indexer.Withdrawal.getOrThrow(wid)).toMatchObject({
      status: "executed",
      offRamp: OFFRAMP,
      updatedAt: BigInt(T0 + 400),
    });
    expect(await indexer.Pool.getOrThrow(poolId())).toMatchObject({
      cash: 3_000n,
      pendingWithdrawals: 0n,
      idleCash: 3_000n,
    });
  });

  it("requests then cancels", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      ...setup(),
      request({ block: 2 }),
      poolEvent(
        "WithdrawalCancelled",
        { requestId: REQ, signer: STRANGER },
        { block: 3 },
      ),
    ]);
    expect(await indexer.Withdrawal.getOrThrow(wid)).toMatchObject({
      status: "cancelled",
      cancelledBy: STRANGER,
    });
    expect(await indexer.Pool.getOrThrow(poolId())).toMatchObject({
      cash: 5_000n,
      pendingWithdrawals: 0n,
      idleCash: 5_000n,
    });
  });
});
