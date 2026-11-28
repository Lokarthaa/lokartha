import { indexer } from "envio";

indexer.onEvent(
  { contract: "PoolGovernance", event: "SignerRegistered" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "SignerRemoved" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ParamsSet" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "WithdrawalAccountSet" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "OffRampSet" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeProposed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeExecuted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeCancelled" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryProposed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryExecuted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryCancelled" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ApprovalUsed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);
