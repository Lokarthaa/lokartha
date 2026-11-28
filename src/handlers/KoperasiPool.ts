import { indexer } from "envio";

indexer.onEvent({ contract: "KoperasiPool", event: "Funded" }, async () => {
  // Entity updates land in the next tasks.
});

indexer.onEvent({ contract: "KoperasiPool", event: "PoolPaused" }, async () => {
  // Entity updates land in the next tasks.
});

indexer.onEvent(
  { contract: "KoperasiPool", event: "PoolUnpaused" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanSubmitted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "ReviewStarted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanApproved" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRejected" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "ReverificationRequested" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "TermsConfirmed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanCancelled" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDisbursed" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent({ contract: "KoperasiPool", event: "LoanRepaid" }, async () => {
  // Entity updates land in the next tasks.
});

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanFullyRepaid" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRestructured" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDefaulted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanWrittenDown" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalRequested" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalExecuted" },
  async () => {
    // Entity updates land in the next tasks.
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalCancelled" },
  async () => {
    // Entity updates land in the next tasks.
  },
);
