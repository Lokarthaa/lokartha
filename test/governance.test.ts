import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  bytes32,
  CHAIN_A,
  CHAIN_B,
  GOV,
  govEvent,
  OFFRAMP,
  poolCreated,
  poolId,
  run,
  STRANGER,
  T0,
} from "./helpers.ts";

const PARAMS = {
  aprBps: [1800n, 2400n, 3000n],
  maxLoanBps: 2500n,
  singleApprovalLimit: 1_000_000_000n,
  maxOverrideBps: 12_000n,
  withdrawDelay: 300n,
  serviceFeeBps: 1000n,
};
const ACCOUNT = bytes32(0xacc1);
const OFFICER = "0x00000000000000000000000000000000000e0001";
const MANAGER = "0x00000000000000000000000000000000000e0002";
const NEWBIE = "0x00000000000000000000000000000000000e0003";
const govId = (chainId = CHAIN_A) => `${chainId}-${GOV}`;

const init = [
  govEvent("ParamsSet", { params: PARAMS }),
  govEvent("OffRampSet", { offRamp: OFFRAMP }),
  govEvent("WithdrawalAccountSet", { withdrawalAccountRef: ACCOUNT }),
  govEvent("SignerRegistered", { account: OFFICER, role: 1n }),
  govEvent("SignerRegistered", { account: MANAGER, role: 2n }),
];

describe("governance settings", () => {
  it("copies params, off-ramp and withdrawal account onto the pool", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [poolCreated(), ...init]);

    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool).toMatchObject({
      maxLoanBps: 2500,
      offRamp: OFFRAMP,
      withdrawalAccountRef: ACCOUNT,
    });
    // bigints are stored as strings
    expect(JSON.parse(pool.paramsJson ?? "null")).toEqual({
      aprBps: ["1800", "2400", "3000"],
      maxLoanBps: "2500",
      singleApprovalLimit: "1000000000",
      maxOverrideBps: "12000",
      withdrawDelay: "300",
      serviceFeeBps: "1000",
    });
  });

  it("applies settings that arrive before PoolCreated", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [...init, poolCreated()]);
    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool.offRamp).toBe(OFFRAMP);
    expect(pool.maxLoanBps).toBe(2500);
    expect(pool.withdrawalAccountRef).toBe(ACCOUNT);
  });

  it("keeps two chains apart", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [poolCreated(), ...init], CHAIN_A);
    await run(
      indexer,
      [poolCreated(), govEvent("OffRampSet", { offRamp: STRANGER })],
      CHAIN_B,
    );
    expect((await indexer.Pool.getOrThrow(poolId(CHAIN_A))).offRamp).toBe(
      OFFRAMP,
    );
    expect((await indexer.Pool.getOrThrow(poolId(CHAIN_B))).offRamp).toBe(
      STRANGER,
    );
  });
});

describe("signers", () => {
  it("registers and removes signers with an active flag", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [poolCreated(), ...init]);
    expect(
      await indexer.Signer.getOrThrow(`${govId()}-${OFFICER}-1`),
    ).toMatchObject({
      governance: GOV,
      account: OFFICER,
      role: 1,
      active: true,
    });

    await run(indexer, [
      govEvent("SignerRemoved", { account: OFFICER, role: 1n }, { block: 2 }),
    ]);
    expect(
      (await indexer.Signer.getOrThrow(`${govId()}-${OFFICER}-1`)).active,
    ).toBe(false);
    expect(
      (await indexer.Signer.getOrThrow(`${govId()}-${MANAGER}-2`)).active,
    ).toBe(true);

    await run(indexer, [
      govEvent(
        "SignerRegistered",
        { account: OFFICER, role: 1n },
        { block: 3 },
      ),
    ]);
    expect(
      (await indexer.Signer.getOrThrow(`${govId()}-${OFFICER}-1`)).active,
    ).toBe(true);
  });
});

describe("delayed changes", () => {
  const changeId = bytes32(0xc1);
  const payload = `0x${"00".repeat(31)}01` as const;

  it("proposes then executes a change", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      govEvent("ChangeProposed", {
        changeId,
        kind: 4n,
        payload,
        executableAt: BigInt(T0 + 259_200),
      }),
    ]);
    expect(
      await indexer.PendingChange.getOrThrow(`${govId()}-${changeId}`),
    ).toMatchObject({
      chainId: CHAIN_A,
      governance: GOV,
      changeId,
      kind: "4",
      status: "proposed",
      payload,
      executableAt: BigInt(T0 + 259_200),
    });

    await run(indexer, [
      govEvent("ChangeExecuted", { changeId }, { block: 2, ts: T0 + 259_300 }),
      govEvent(
        "OffRampSet",
        { offRamp: NEWBIE },
        { block: 2, ts: T0 + 259_300 },
      ),
    ]);
    expect(
      await indexer.PendingChange.getOrThrow(`${govId()}-${changeId}`),
    ).toMatchObject({ status: "executed", updatedAt: BigInt(T0 + 259_300) });
    expect((await indexer.Pool.getOrThrow(poolId())).offRamp).toBe(NEWBIE);
  });

  it("cancels a change and records who cancelled it", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      govEvent("ChangeProposed", {
        changeId,
        kind: 2n,
        payload,
        executableAt: 99n,
      }),
      govEvent("ChangeCancelled", { changeId, by: MANAGER }, { block: 2 }),
    ]);
    expect(
      await indexer.PendingChange.getOrThrow(`${govId()}-${changeId}`),
    ).toMatchObject({
      status: "cancelled",
      cancelledBy: MANAGER,
    });
  });

  it("tracks a recovery as a change of kind recovery", async () => {
    const indexer = createTestIndexer();
    const rec = bytes32(0xd1);
    await run(indexer, [
      poolCreated(),
      ...init,
      govEvent("RecoveryProposed", { recoveryId: rec, executableAt: 777n }),
    ]);
    expect(
      await indexer.PendingChange.getOrThrow(`${govId()}-${rec}`),
    ).toMatchObject({
      kind: "recovery",
      status: "proposed",
      executableAt: 777n,
    });

    // Execution replaces every signer: removals first, then registrations.
    await run(indexer, [
      govEvent("SignerRemoved", { account: OFFICER, role: 1n }, { block: 2 }),
      govEvent("SignerRemoved", { account: MANAGER, role: 2n }, { block: 2 }),
      govEvent("SignerRegistered", { account: NEWBIE, role: 1n }, { block: 2 }),
      govEvent("RecoveryExecuted", { recoveryId: rec }, { block: 2 }),
    ]);
    expect(
      (await indexer.PendingChange.getOrThrow(`${govId()}-${rec}`)).status,
    ).toBe("executed");
    const signers = await indexer.Signer.getAll();
    expect(signers.filter((s) => s.active).map((s) => s.account)).toEqual([
      NEWBIE,
    ]);

    const rec2 = bytes32(0xd2);
    await run(indexer, [
      govEvent(
        "RecoveryProposed",
        { recoveryId: rec2, executableAt: 999n },
        { block: 3 },
      ),
      govEvent(
        "RecoveryCancelled",
        { recoveryId: rec2, by: NEWBIE },
        { block: 3 },
      ),
    ]);
    expect(
      await indexer.PendingChange.getOrThrow(`${govId()}-${rec2}`),
    ).toMatchObject({
      kind: "recovery",
      status: "cancelled",
      cancelledBy: NEWBIE,
    });
  });
});

describe("approvals", () => {
  it("logs every used approval", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      govEvent("ApprovalUsed", {
        signer: OFFICER,
        action: 1n,
        subject: bytes32(0x21),
        nonce: 5n,
      }),
    ]);
    const rows = await indexer.ApprovalUsed.getAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chainId: CHAIN_A,
      governance: GOV,
      signer: OFFICER,
      action: 1,
      subject: bytes32(0x21),
      nonce: 5n,
    });
  });
});
