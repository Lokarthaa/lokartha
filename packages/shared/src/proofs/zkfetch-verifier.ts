import { z } from "zod";
import { claimIdentifier } from "./claim";
import { ReclaimProofSchema, type SourceKind } from "./types";
import {
  allowsMonth,
  checkBoundClaim,
  isTrustedWitness,
  type ProofExpectation,
  type ProofVerifier,
  parseJson,
  queryMonth,
  recoverSigner,
  reject,
  sameAddress,
  type VerifyResult,
} from "./verifier";

/** The sources a pasted link can prove, and what the proof must have fetched. */
export type ZkFetchKind = Extract<
  SourceKind,
  "bank" | "qris" | "payroll" | "ideb"
>;

/**
 * The response patterns of each source. The whole JSON document is captured
 * as one parameter named `data`, which is what the evidence schemas parse.
 */
const PATTERNS: Record<ZkFetchKind, string> = {
  bank: '(?<data>\\{"accountHolderName".*\\})',
  qris: '(?<data>\\{"merchantName".*\\})',
  payroll: '(?<data>\\{"employerName".*\\})',
  ideb: '(?<data>\\{"facilities".*\\})',
};

/** The matches and redactions to ask zkFetch for, and to demand back in the proof. */
export function zkFetchSpec(kind: ZkFetchKind): {
  responseMatches: { type: "regex"; value: string }[];
  responseRedactions: { regex: string }[];
} {
  return {
    responseMatches: [{ type: "regex", value: PATTERNS[kind] }],
    responseRedactions: [{ regex: PATTERNS[kind] }],
  };
}

export interface ZkFetchVerifierConfig {
  /** The exact origin and path each source's link must point at. */
  sources: Partial<Record<ZkFetchKind, { url: string }>>;
}

const Parameters = z.object({
  url: z.string(),
  method: z.string(),
  responseMatches: z.array(z.record(z.string(), z.unknown())).optional(),
  responseRedactions: z.array(z.record(z.string(), z.unknown())).optional(),
});

/** The refs ride in `contextMessage`, the way zkFetch carries a caller's context. */
const Context = z.object({
  contextMessage: z.string(),
  extractedParameters: z.object({ data: z.string() }),
});
const Binding = z.object({
  applicationRef: z.string(),
  applicantRef: z.string(),
});

/** `origin + pathname` of a url, or undefined when it does not parse. */
function originAndPath(url: string): string | undefined {
  try {
    const { origin, pathname } = new URL(url);
    return `${origin}${pathname}`;
  } catch {
    return undefined;
  }
}

const blank = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

/** The fields that decide what a match accepts; defaults and empty extras are ignored. */
function sameMatches(given: unknown[] | undefined, kind: ZkFetchKind): boolean {
  const want = zkFetchSpec(kind).responseMatches;
  if (!given || given.length !== want.length) return false;
  return want.every((match, i) => {
    const item = given[i] as Record<string, unknown>;
    return (
      item.type === match.type && item.value === match.value && !item.invert
    );
  });
}

function sameRedactions(
  given: unknown[] | undefined,
  kind: ZkFetchKind,
): boolean {
  const want = zkFetchSpec(kind).responseRedactions;
  if (!given || given.length !== want.length) return false;
  return want.every((redaction, i) => {
    const item = given[i] as Record<string, unknown>;
    return (
      item.regex === redaction.regex &&
      blank(item.jsonPath) &&
      blank(item.xPath) &&
      blank(item.hash)
    );
  });
}

/**
 * Verifies a zkFetch proof of a link the server fetched itself. Unlike a
 * provider-based proof there is no provider hash to trust: the signed request
 * spec is compared with the one the server asked for, so a proof of any other
 * request, pattern or origin is refused. Pure: no I/O, never throws.
 */
export class ZkFetchProofVerifier implements ProofVerifier {
  constructor(private readonly config: ZkFetchVerifierConfig) {}

  async verify(
    proof: unknown,
    expect: ProofExpectation,
  ): Promise<VerifyResult> {
    const parsedProof = ReclaimProofSchema.safeParse(proof);
    if (!parsedProof.success) return reject("MALFORMED");
    const { claimData, witnesses, extractedParameterValues } = parsedProof.data;
    const signature = parsedProof.data.signatures[0];
    const witness = witnesses[0];
    if (signature === undefined || witness === undefined) {
      return reject("MALFORMED");
    }
    const parameters = Parameters.safeParse(parseJson(claimData.parameters));
    const context = Context.safeParse(parseJson(claimData.context));
    if (!parameters.success || !context.success) return reject("MALFORMED");
    const binding = Binding.safeParse(parseJson(context.data.contextMessage));
    const month = queryMonth(parameters.data.url);
    if (!binding.success || month === undefined) return reject("MALFORMED");

    const proved = originAndPath(parameters.data.url);
    const kind = (Object.keys(this.config.sources) as ZkFetchKind[]).find(
      (candidate) => {
        const source = this.config.sources[candidate];
        return (
          proved !== undefined &&
          source !== undefined &&
          originAndPath(source.url) === proved
        );
      },
    );
    if (kind === undefined) return reject("UNKNOWN_PROVIDER");
    if (parameters.data.method.toUpperCase() !== "GET") {
      return reject("UNKNOWN_PROVIDER");
    }
    if (
      !sameMatches(parameters.data.responseMatches, kind) ||
      !sameRedactions(parameters.data.responseRedactions, kind)
    ) {
      return reject("UNKNOWN_PROVIDER");
    }
    // A month applies to per-month bank and QRIS proofs only.
    if (month !== null && !allowsMonth(kind)) return reject("MALFORMED");

    const recomputed = claimIdentifier(
      claimData.provider,
      claimData.parameters,
      claimData.context,
    );
    if (
      parsedProof.data.identifier !== claimData.identifier ||
      claimData.identifier !== recomputed ||
      extractedParameterValues.data !== context.data.extractedParameters.data
    ) {
      return reject("IDENTIFIER_MISMATCH");
    }

    const signer = await recoverSigner(
      {
        identifier: claimData.identifier,
        owner: claimData.owner,
        timestampS: claimData.timestampS,
        epoch: claimData.epoch,
      },
      signature,
    );
    if (signer === undefined || !sameAddress(signer, witness.id)) {
      return reject("BAD_SIGNATURE");
    }
    if (!isTrustedWitness(expect, kind, signer)) {
      return reject("UNTRUSTED_WITNESS");
    }

    return checkBoundClaim(
      {
        kind,
        claim: {
          applicationRef: binding.data.applicationRef,
          applicantRef: binding.data.applicantRef,
          data: context.data.extractedParameters.data,
          month,
        },
        timestampS: claimData.timestampS,
        claimIdentifier: claimData.identifier,
        witness: signer,
      },
      expect,
    );
  }
}
