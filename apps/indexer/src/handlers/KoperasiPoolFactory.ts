import { indexer } from "envio";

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
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "ScorerSet" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "GlobalPaused" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "GlobalUnpaused" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "ScoreConsumed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPoolFactory", event: "LoanIdConsumed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);
