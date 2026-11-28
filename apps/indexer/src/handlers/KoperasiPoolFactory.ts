import { indexer } from "envio";
import {
  getChainState,
  getGovernance,
  getPool,
  lower,
  savePool,
} from "../lib/state.ts";

// Every pool and governance contract is registered from its factory event.
indexer.contractRegister(
  { contract: "KoperasiPoolFactory", event: "PoolCreated" },
  async ({ event, context }) => {
    context.chain.KoperasiPool.add(event.params.pool);
    context.chain.PoolGovernance.add(event.params.governance);
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "PoolCreated" },
  async ({ event, context }) => {
    const { chainId, block } = event;
    const { koperasiRef, pool: poolAddress, governance } = event.params;

    // Pool or governance events can be seen first: keep what they stored.
    const link = await getGovernance(context, chainId, governance);
    const pool = await getPool(context, chainId, poolAddress, block);
    const created = {
      ...pool,
      koperasiRef,
      governance: lower(governance),
      maxLoanBps: link.maxLoanBps,
      paramsJson: link.paramsJson,
      offRamp: link.offRamp,
      withdrawalAccountRef: link.withdrawalAccountRef,
      createdAtBlock: BigInt(block.number),
      createdAtTimestamp: BigInt(block.timestamp),
    };
    context.Governance.set({ ...link, pool_id: pool.id });
    context.Koperasi.set({
      id: `${chainId}-${koperasiRef}`,
      chainId,
      koperasiRef,
      pool_id: pool.id,
      createdAtBlock: BigInt(block.number),
      createdAtTimestamp: BigInt(block.timestamp),
    });
    const state = await getChainState(context, chainId, block.timestamp);
    context.ChainState.set({
      ...state,
      factory: lower(event.srcAddress),
      updatedAt: BigInt(block.timestamp),
    });
    await savePool(context, created, block.timestamp);
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "GlobalPaused" },
  async ({ event, context }) => {
    const state = await getChainState(
      context,
      event.chainId,
      event.block.timestamp,
    );
    context.ChainState.set({
      ...state,
      globalPaused: true,
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "GlobalUnpaused" },
  async ({ event, context }) => {
    const state = await getChainState(
      context,
      event.chainId,
      event.block.timestamp,
    );
    context.ChainState.set({
      ...state,
      globalPaused: false,
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

// Light log events; indexed in the governance and attestation task.
indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "ScorerSet" },
  async () => {},
);
indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "ScoreConsumed" },
  async () => {},
);
indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "LoanIdConsumed" },
  async () => {},
);
