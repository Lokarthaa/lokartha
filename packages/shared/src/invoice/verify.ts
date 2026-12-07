/**
 * The invoice's own proof. It is signed like the other dev proofs but is not one
 * of the four income sources, so it stays out of their tables and consents.
 */
import type { Address, Hex } from "viem";
import { signClaim } from "../proofs/claim";
import type { DevProof } from "../proofs/types";
import {
  checkBinding,
  openDevProof,
  type ProofRejectReason,
} from "../proofs/verifier";
import { InvoiceEvidence } from "./evidence";

export const INVOICE_PROVIDER = "lokartha-dev/efaktur-invoice";

export function signInvoiceProof(args: {
  url: string;
  payload: unknown;
  binding: { applicationRef: string; applicantRef: string };
  timestampS: number;
  privateKey: Hex;
}): Promise<DevProof> {
  return signClaim({ ...args, provider: INVOICE_PROVIDER });
}

export type InvoiceVerifyResult =
  | { ok: true; invoice: InvoiceEvidence; claimIdentifier: Hex }
  | { ok: false; reason: ProofRejectReason };

export async function verifyInvoiceProof(
  proof: unknown,
  expect: {
    applicationRef: string;
    applicantRef: string;
    nowS: number;
    maxAgeS?: number;
    trustedWitnesses: Address[];
  },
): Promise<InvoiceVerifyResult> {
  const opened = await openDevProof(proof, (provider) =>
    provider === INVOICE_PROVIDER ? "invoice" : undefined,
  );
  if (!opened.ok) return opened;
  const trusted = expect.trustedWitnesses.some(
    (address) => address.toLowerCase() === opened.witness.toLowerCase(),
  );
  if (!trusted) return { ok: false, reason: "UNTRUSTED_WITNESS" };
  const unbound = checkBinding(opened.claim, opened.timestampS, expect);
  if (unbound) return { ok: false, reason: unbound };
  let data: unknown;
  try {
    data = JSON.parse(opened.claim.data);
  } catch {
    return { ok: false, reason: "MALFORMED_DATA" };
  }
  const invoice = InvoiceEvidence.safeParse(data);
  return invoice.success
    ? {
        ok: true,
        invoice: invoice.data,
        claimIdentifier: opened.claimIdentifier,
      }
    : { ok: false, reason: "MALFORMED_DATA" };
}

/**
 * The invoice inside a Reclaim Builder result, once the result itself was
 * verified (attestor signatures, provider, session) by the Builder client:
 * the same binding, freshness and shape checks as the dev proof above.
 */
export function checkBuilderInvoice(
  claim: {
    applicationRef: string;
    applicantRef: string;
    /** The provider's extracted `data` parameter: the invoice as JSON. */
    data: string;
    timestampS: number;
    claimIdentifier: Hex;
  },
  expect: {
    applicationRef: string;
    applicantRef: string;
    nowS: number;
    maxAgeS?: number;
  },
): InvoiceVerifyResult {
  const unbound = checkBinding(
    {
      applicationRef: claim.applicationRef,
      applicantRef: claim.applicantRef,
      data: claim.data,
      month: null,
    },
    claim.timestampS,
    expect,
  );
  if (unbound) return { ok: false, reason: unbound };
  let data: unknown;
  try {
    data = JSON.parse(claim.data);
  } catch {
    return { ok: false, reason: "MALFORMED_DATA" };
  }
  const invoice = InvoiceEvidence.safeParse(data);
  return invoice.success
    ? {
        ok: true,
        invoice: invoice.data,
        claimIdentifier: claim.claimIdentifier,
      }
    : { ok: false, reason: "MALFORMED_DATA" };
}
