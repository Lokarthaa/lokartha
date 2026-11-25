import { indexer, type Pool } from "envio";

/**
 * Pools are EIP-1167 clones: their address is only known from the factory's
 * event, so every new pool is registered for indexing here.
 */
indexer.contractRegister(
  { contract: "KoperasiPoolFactory", event: "PoolCreated" },
  async ({ event, context }) => {
    context.chain.KoperasiPool.add(event.params.pool);
  },
);

indexer.onEvent(
  {
    contract: "KoperasiPoolFactory",
    event: "PoolCreated",
    fields: { transaction: ["hash"] },
  },
  async ({ event, context }) => {
    const pool: Pool = {
      id: event.params.pool,
      koperasiRef: event.params.koperasiRef,
      governance: event.params.governance,
      createdBlock: BigInt(event.block.number),
      txHash: event.transaction.hash,
    };
    context.Pool.set(pool);
  },
);
