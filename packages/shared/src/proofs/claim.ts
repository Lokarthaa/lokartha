import { type Address, type Hex, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalJson } from "../canonical";
import { type DevProof, PROVIDERS, type SourceKind } from "./types";

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
const DEV_EPOCH = 1;
const DEV_WITNESS_URL = "dev";

/**
 * keccak256 over `provider \n parameters \n context`, as Reclaim derives claim ids.
 *
 * The newline join is unambiguous only because every field is newline-free:
 * the provider is a fixed name, and parameters and context are canonicalJson
 * output, whose JSON string escaping turns any newline in a value into `\n`.
 */
export function claimIdentifier(
  provider: string,
  parameters: string,
  context: string,
): Hex {
  return keccak256(toBytes([provider, parameters, context].join("\n")));
}

/** The exact text the witness signs: lowercased fields joined by newlines. */
export function serializeClaim(c: {
  identifier: Hex;
  owner: Address;
  timestampS: number;
  epoch: number;
}): string {
  return [c.identifier, c.owner, c.timestampS, c.epoch]
    .join("\n")
    .toLowerCase();
}

/** Claim context: binding refs plus the payload, so both are covered by the identifier. */
export function buildContext(
  binding: { applicationRef: string; applicantRef: string },
  payload: unknown,
): string {
  return canonicalJson({
    contextAddress: ZERO_ADDRESS,
    contextMessage: canonicalJson({
      applicationRef: binding.applicationRef,
      applicantRef: binding.applicantRef,
    }),
    extractedParameters: { data: canonicalJson(payload) },
  });
}

/** Build and sign a dev proof for one source response. */
export function signDevProof({
  kind,
  ...args
}: {
  kind: SourceKind;
  url: string;
  payload: unknown;
  binding: { applicationRef: string; applicantRef: string };
  timestampS: number;
  privateKey: Hex;
}): Promise<DevProof> {
  return signClaim({ ...args, provider: PROVIDERS[kind] });
}

/** Signs a claim for any dev provider. */
export async function signClaim(args: {
  provider: string;
  url: string;
  payload: unknown;
  binding: { applicationRef: string; applicantRef: string };
  timestampS: number;
  privateKey: Hex;
}): Promise<DevProof> {
  const account = privateKeyToAccount(args.privateKey);
  const { provider } = args;
  const parameters = canonicalJson({ url: args.url, method: "GET" });
  const context = buildContext(args.binding, args.payload);
  const identifier = claimIdentifier(provider, parameters, context);
  const signature = await account.signMessage({
    message: serializeClaim({
      identifier,
      owner: account.address,
      timestampS: args.timestampS,
      epoch: DEV_EPOCH,
    }),
  });
  return {
    identifier,
    claimData: {
      provider,
      parameters,
      owner: account.address,
      timestampS: args.timestampS,
      context,
      identifier,
      epoch: DEV_EPOCH,
    },
    signatures: [signature],
    witnesses: [{ id: account.address, url: DEV_WITNESS_URL }],
    extractedParameterValues: { data: canonicalJson(args.payload) },
  };
}
