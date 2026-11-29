import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  attestationEvent,
  bytes32,
  CHAIN_A,
  CHAIN_B,
  FACTORY,
  factoryEvent,
  LOAN,
  OFFRAMP,
  POOL,
  poolCreated,
  poolId,
  run,
  STRANGER,
  T0,
  tokenEvent,
} from "./helpers.ts";

describe("attestations", () => {
  it("records an attestation per chain", async () => {
    const indexer = createTestIndexer();
    const params = {
      id: bytes32(0x51),
      applicationRef: LOAN,
      commitment: bytes32(0x52),
      periodEnd: 1_800_000_000n,
      verifierKind: 2n,
    };
    await run(
      indexer,
      [attestationEvent("AttestationRecorded", params)],
      CHAIN_A,
    );
    await run(
      indexer,
      [attestationEvent("AttestationRecorded", params)],
      CHAIN_B,
    );

    const rows = await indexer.Attestation.getAll();
    expect(rows).toHaveLength(2);
    expect(
      await indexer.Attestation.getOrThrow(`${CHAIN_A}-${params.id}`),
    ).toMatchObject({
      chainId: CHAIN_A,
      attestationId: params.id,
      applicationRef: LOAN,
      commitment: bytes32(0x52),
      periodEnd: 1_800_000_000n,
      verifierKind: 2,
      timestamp: BigInt(T0),
    });
  });
});

describe("factory log events", () => {
  it("stores the scorer, consumed scores and loan ids", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      factoryEvent("ScorerSet", { previous: OFFRAMP, current: STRANGER }),
      factoryEvent("ScoreConsumed", {
        digest: bytes32(0x61),
        nonce: 9n,
        pool: POOL,
      }),
      factoryEvent("LoanIdConsumed", { loanId: LOAN, pool: POOL }),
    ]);
    expect(await indexer.ChainState.getOrThrow(String(CHAIN_A))).toMatchObject({
      scorer: STRANGER,
    });
    expect(await indexer.ConfigEvent.getAll()).toEqual([
      expect.objectContaining({
        contract: "KoperasiPoolFactory",
        name: "ScorerSet",
        address: STRANGER,
      }),
    ]);
    expect(await indexer.ScoreConsumed.getAll()).toEqual([
      expect.objectContaining({
        digest: bytes32(0x61),
        nonce: 9n,
        pool: POOL,
        chainId: CHAIN_A,
      }),
    ]);
    expect(
      await indexer.LoanIdConsumed.getOrThrow(`${CHAIN_A}-${LOAN}`),
    ).toMatchObject({
      loanId: LOAN,
      pool: POOL,
    });
  });
});

describe("token log events", () => {
  it("keeps mints and burns as history without touching cash", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [
      poolCreated(),
      tokenEvent("RegistrySet", { registry: FACTORY }),
      tokenEvent("PoolMint", {
        pool: POOL,
        amount: 500n,
        kind: 0n,
        ref: bytes32(0x71),
        loanId: bytes32(0),
      }),
      tokenEvent("PoolMint", {
        pool: POOL,
        amount: 300n,
        kind: 1n,
        ref: bytes32(0x72),
        loanId: LOAN,
      }),
      tokenEvent("OffRampBurn", {
        pool: POOL,
        holder: OFFRAMP,
        amount: 200n,
        ref: bytes32(0x73),
      }),
    ]);
    const rows = (await indexer.TokenEvent.getAll()).sort((a, b) =>
      a.ref.localeCompare(b.ref),
    );
    expect(rows.map((r) => [r.kind, r.amount, r.pool_id])).toEqual([
      ["mint_deposit", 500n, poolId()],
      ["mint_repayment", 300n, poolId()],
      ["burn", 200n, poolId()],
    ]);
    expect(rows[1]?.loanId).toBe(LOAN);
    expect(rows[2]?.holder).toBe(OFFRAMP);
    expect(rows[0]?.loanId).toBeUndefined();
    expect((await indexer.Pool.getOrThrow(poolId())).cash).toBe(0n);
    expect(await indexer.ConfigEvent.getAll()).toEqual([
      expect.objectContaining({
        contract: "MockIDRX",
        name: "RegistrySet",
        address: FACTORY,
      }),
    ]);
  });
});
