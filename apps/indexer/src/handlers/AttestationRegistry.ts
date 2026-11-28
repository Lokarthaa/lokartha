import { indexer } from "envio";

indexer.onEvent(
  { contract: "AttestationRegistry", event: "AttestationRecorded" },
  async () => {
    // Entity updates land in the next tasks.
  },
);
