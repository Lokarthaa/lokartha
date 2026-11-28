import { indexer } from "envio";
import { poolId, savePool } from "../lib/state.ts";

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

// History rows are written in the governance and attestations task.
indexer.onEvent({ contract: "MockIDRX", event: "RegistrySet" }, async () => {});
indexer.onEvent({ contract: "MockIDRX", event: "PoolMint" }, async () => {});
indexer.onEvent({ contract: "MockIDRX", event: "OffRampBurn" }, async () => {});
