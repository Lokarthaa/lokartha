import { indexer } from "envio";

indexer.onEvent(
  { contract: "AttestationRegistry", event: "AttestationRecorded" },
  async ({ event, context }) => {
    const { chainId, params, block } = event;
    context.Attestation.set({
      id: `${chainId}-${params.id}`,
      chainId,
      attestationId: params.id,
      applicationRef: params.applicationRef,
      commitment: params.commitment,
      periodEnd: params.periodEnd,
      verifierKind: Number(params.verifierKind),
      timestamp: BigInt(block.timestamp),
    });
  },
);
