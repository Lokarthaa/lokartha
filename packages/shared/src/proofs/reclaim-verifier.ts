import type { Hex } from "viem";
import { z } from "zod";
import { claimIdentifier } from "./claim";
import { ReclaimProofSchema, type SourceKind } from "./types";
import {
  allowsMonth,
  checkBoundClaim,
  isTrustedWitness,
  type ParsedClaim,
  type ProofExpectation,
  type ProofVerifier,
  parseJson,
  queryMonth,
  recoverSigner,
  reject,
  sameAddress,
  type VerifyResult,
} from "./verifier";

/** What one source kind must look like for the verifier to accept it. */
export interface ReclaimProviderConfig {
  /** Reclaim provider hashes (`context.providerHash`) accepted for this kind. */
  providerHashes: Hex[];
  /** The exact origin and path the proof must have fetched. */
  url: string;
}

export interface ReclaimVerifierConfig {
  providers: Partial<Record<SourceKind, ReclaimProviderConfig>>;
}

/** A real Reclaim claim carries the refs, provider hash and payload at the top of its context. */
const ReclaimContext = z.object({
  applicationRef: z.string(),
  applicantRef: z.string(),
  providerHash: z.string(),
  extractedParameters: z.object({ data: z.string() }),
});
const ClaimParameters = z.object({ url: z.string() });

interface ParsedReclaimClaim extends ParsedClaim {
  providerHash: string;
  url: string;
}

function parseReclaimClaim(
  parameters: string,
  context: string,
): ParsedReclaimClaim | null {
  const params = ClaimParameters.safeParse(parseJson(parameters));
  const ctx = ReclaimContext.safeParse(parseJson(context));
  if (!params.success || !ctx.success) return null;
  const month = queryMonth(params.data.url);
  if (month === undefined) return null;
  return {
    applicationRef: ctx.data.applicationRef,
    applicantRef: ctx.data.applicantRef,
    data: ctx.data.extractedParameters.data,
    month,
    providerHash: ctx.data.providerHash,
    url: params.data.url,
  };
}

/** `origin + pathname` of a url, or undefined when it does not parse. */
function originAndPath(url: string): string | undefined {
  try {
    const { origin, pathname } = new URL(url);
    return `${origin}${pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * Verifies real Reclaim proofs locally: no SDK, no I/O, never throws.
 *
 * The kind comes from the provider hash in the signed context, because
 * `claimData.provider` is `"http"` for every Reclaim http provider. The signer
 * is the attestor named in `witnesses[0].id`; `claimData.owner` is the
 * claimant's key and does not sign.
 */
export class ReclaimProofVerifier implements ProofVerifier {
  constructor(private readonly config: ReclaimVerifierConfig) {}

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
    const claim = parseReclaimClaim(claimData.parameters, claimData.context);
    if (claim === null) return reject("MALFORMED");

    const kind = this.kindOf(claim);
    if (kind === undefined) return reject("UNKNOWN_PROVIDER");
    // A month applies to per-month bank and QRIS proofs only.
    if (claim.month !== null && !allowsMonth(kind)) return reject("MALFORMED");

    const recomputed = claimIdentifier(
      claimData.provider,
      claimData.parameters,
      claimData.context,
    );
    if (
      parsedProof.data.identifier !== claimData.identifier ||
      claimData.identifier !== recomputed ||
      extractedParameterValues.data !== claim.data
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
        claim,
        timestampS: claimData.timestampS,
        claimIdentifier: claimData.identifier,
        witness: signer,
      },
      expect,
    );
  }

  /** The kind whose configured provider hash and url both match the claim. */
  private kindOf(claim: ParsedReclaimClaim): SourceKind | undefined {
    const proved = originAndPath(claim.url);
    if (proved === undefined) return undefined;
    const hash = claim.providerHash.toLowerCase();
    for (const [kind, provider] of Object.entries(this.config.providers)) {
      if (provider === undefined) continue;
      if (!provider.providerHashes.some((h) => h.toLowerCase() === hash)) {
        continue;
      }
      return originAndPath(provider.url) === proved
        ? (kind as SourceKind)
        : undefined;
    }
    return undefined;
  }
}
