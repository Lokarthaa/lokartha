import { indexer } from "envio";

indexer.onEvent({ contract: "MockIDRX", event: "RegistrySet" }, async () => {
  // Entity updates land in the next tasks.
});

indexer.onEvent({ contract: "MockIDRX", event: "PoolMint" }, async () => {
  // Entity updates land in the next tasks.
});

indexer.onEvent({ contract: "MockIDRX", event: "OffRampBurn" }, async () => {
  // Entity updates land in the next tasks.
});
