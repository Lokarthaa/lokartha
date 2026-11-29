import { indexer } from "envio";
import { logId, lower, poolId, savePool } from "../lib/state.ts";

// A pool's cash is MockIDRX.balanceOf(pool), so it follows the token's
// Transfer events (mints, disbursements, fee payouts, withdrawals) and nothing
// else. Transfers that do not touch a known pool are ignored.
indexer.onEvent(
  { contract: "MockIDRX", event: "Transfer" },
  async ({ event, context }) => {
    const { chainId, block } = event;
    const { from, to, value } = event.params;

    const sender = await context.Pool.get(poolId(chainId, from));
    const receiver = await context.Pool.get(poolId(chainId, to));
    if (sender && receiver && sender.id === receiver.id) {
      return;
    }
    if (sender) {
      await savePool(
        context,
        { ...sender, cash: sender.cash - value },
        block.timestamp,
      );
    }
    if (receiver) {
      await savePool(
        context,
        { ...receiver, cash: receiver.cash + value },
        block.timestamp,
      );
    }
  },
);

// Mints and burns are kept as history only: counting them again would double
// the cash that the Transfer events already account for.
indexer.onEvent(
  { contract: "MockIDRX", event: "PoolMint" },
  async ({ event, context }) => {
    const { chainId, block, params } = event;
    const repayment = params.kind === 1n;
    context.TokenEvent.set({
      id: logId(chainId, block.number, event.logIndex),
      chainId,
      pool_id: poolId(chainId, params.pool),
      kind: repayment ? "mint_repayment" : "mint_deposit",
      amount: params.amount,
      holder: undefined,
      ref: params.ref,
      loanId: repayment ? params.loanId : undefined,
      blockNumber: BigInt(block.number),
      timestamp: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "MockIDRX", event: "OffRampBurn" },
  async ({ event, context }) => {
    const { chainId, block, params } = event;
    context.TokenEvent.set({
      id: logId(chainId, block.number, event.logIndex),
      chainId,
      pool_id: poolId(chainId, params.pool),
      kind: "burn",
      amount: params.amount,
      holder: lower(params.holder),
      ref: params.ref,
      loanId: undefined,
      blockNumber: BigInt(block.number),
      timestamp: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "MockIDRX", event: "RegistrySet" },
  async ({ event, context }) => {
    const { chainId, block } = event;
    context.ConfigEvent.set({
      id: logId(chainId, block.number, event.logIndex),
      chainId,
      contract: "MockIDRX",
      name: "RegistrySet",
      address: lower(event.params.registry),
      timestamp: BigInt(block.timestamp),
    });
  },
);
