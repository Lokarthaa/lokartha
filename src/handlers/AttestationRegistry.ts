import { type Attestation, indexer } from "envio";

/** On-chain attestation of verified cash-flow evidence (no personal data on chain). */
indexer.onEvent(
  {
    contract: "AttestationRegistry",
    event: "AttestationRecorded",
    fields: { transaction: ["hash"] },
  },
  async ({ event, context }) => {
    const attestation: Attestation = {
      id: `${event.transaction.hash}_${event.logIndex}`,
      applicationRef: event.params.applicationRef,
      commitment: event.params.commitment,
      periodEnd: event.params.periodEnd,
      verifierKind: Number(event.params.verifierKind),
      registry: event.srcAddress,
      blockNumber: BigInt(event.block.number),
      txHash: event.transaction.hash,
    };
    context.Attestation.set(attestation);
  },
);
