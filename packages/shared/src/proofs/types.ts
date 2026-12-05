import type { Address, Hex } from "viem";
import { z } from "zod";

export type SourceKind = "bank" | "qris" | "payroll" | "ideb";

export const PROVIDERS: Record<SourceKind, string> = {
  bank: "lokartha-dev/bank-statement",
  qris: "lokartha-dev/qris-settlements",
  payroll: "lokartha-dev/payroll-slips",
  ideb: "lokartha-dev/ideb-report",
};

/** Opaque reference that binds a proof to one application or applicant. */
export const BindingRef = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

const Identifier = z.custom<Hex>(
  (value) => typeof value === "string" && HEX_32_BYTES.test(value),
  "expected a 32-byte hex identifier",
);
const WitnessAddress = z.custom<Address>(
  (value) => typeof value === "string" && HEX_ADDRESS.test(value),
  "expected a 20-byte hex address",
);
const Signature = z.custom<Hex>(
  (value) => typeof value === "string" && HEX_SIGNATURE.test(value),
  "expected a 65-byte hex signature",
);

/** Reclaim-shaped proof signed by a dev witness key (EIP-191 personal_sign). */
export const DevProofSchema = z.strictObject({
  identifier: Identifier,
  claimData: z.strictObject({
    provider: z.string(),
    parameters: z.string(),
    owner: WitnessAddress,
    timestampS: z.number().int().nonnegative(),
    context: z.string(),
    identifier: Identifier,
    epoch: z.literal(1),
  }),
  signatures: z.array(Signature).length(1),
  witnesses: z
    .array(z.strictObject({ id: WitnessAddress, url: z.string() }))
    .length(1),
  extractedParameterValues: z.strictObject({ data: z.string() }),
});
export type DevProof = z.infer<typeof DevProofSchema>;

/**
 * A real Reclaim proof as the attestor returns it. Unsigned extras (such as
 * witness urls or response redactions) are tolerated; every field the checks
 * rely on is covered by the claim identifier or the signature.
 */
export const ReclaimProofSchema = z.object({
  identifier: Identifier,
  claimData: z.object({
    provider: z.string(),
    parameters: z.string(),
    owner: WitnessAddress,
    timestampS: z.number().int().nonnegative(),
    context: z.string(),
    identifier: Identifier,
    epoch: z.number().int().positive(),
  }),
  signatures: z.array(Signature).length(1),
  witnesses: z
    .array(z.object({ id: WitnessAddress, url: z.string() }))
    .length(1),
  extractedParameterValues: z.object({ data: z.string() }),
});
export type ReclaimProof = z.infer<typeof ReclaimProofSchema>;
