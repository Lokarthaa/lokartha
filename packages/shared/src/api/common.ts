import { isHex } from "viem";
import { z } from "zod";

/** An id as the API writes it. */
export const Uuid = z.uuid();

/** Whole Rupiah, never negative. */
export const Rupiah = z.number().int().nonnegative();

/** An exact amount in token units (100 per Rupiah), as a decimal string. */
export const Units = z.string().regex(/^\d+$/);

/** An exact amount in token units that may be negative, as a decimal string. */
export const SignedUnits = z.string().regex(/^-?\d+$/);

/** The body of every signature the API takes: the nonce it prepared and the wallet's signature. */
export const SignedBody = z.strictObject({
  nonce: z.string().max(80),
  signature: z.string().max(200),
});
export type SignedBody = z.infer<typeof SignedBody>;

/** What a signer has done: a signature is on record, or it is still missing. */
export const SigningState = z.enum(["signed", "pending"]);
export type SigningState = z.infer<typeof SigningState>;

/** The body of a confirmation: the hash of the transaction the admin's wallet sent. */
export const TxHashBody = z.strictObject({
  txHash: z
    .string()
    .refine((value) => isHex(value, { strict: true }) && value.length === 66),
});
export type TxHashBody = z.infer<typeof TxHashBody>;

/** What a wallet signs: the answer to every "prepare" of an approval. */
export const PreparedApproval = z.object({
  /** JSON for the wallet: the uint256 values are decimal strings. */
  typedData: z.unknown(),
  /** Plain Indonesian. */
  summary: z.string(),
  nonce: z.string(),
  deadline: z.string(),
});
export type PreparedApproval = z.infer<typeof PreparedApproval>;

/** The call the admin's wallet sends: recovery, pause and unpause are all prepared this way. */
export const PreparedTransaction = z.object({
  to: z.string(),
  data: z.string(),
  chainId: z.number().int(),
  /** Plain Indonesian. */
  summary: z.string(),
});
export type PreparedTransaction = z.infer<typeof PreparedTransaction>;

/** The answer to a call that was queued for the relayer. */
export const JobQueued = z.object({ jobId: z.uuid() });
export type JobQueued = z.infer<typeof JobQueued>;

/** The answer to a signature that queues a call only once every signer has signed. */
export const JobQueuedWhenSigned = z.object({ jobId: z.uuid().nullable() });
export type JobQueuedWhenSigned = z.infer<typeof JobQueuedWhenSigned>;
