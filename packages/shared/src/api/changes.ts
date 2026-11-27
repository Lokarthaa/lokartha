import { isAddress, zeroAddress } from "viem";
import { z } from "zod";
import { MAX_APR_BPS } from "../economics";
import { SigningState } from "./common";

export const CHANGE_KINDS = [
  "AddSigner",
  "RemoveSigner",
  "SetParams",
  "SetWithdrawalAccount",
  "SetOffRamp",
] as const;

export const CHANGE_STATUSES = [
  "signing",
  "proposing",
  "pending",
  "executing",
  "executed",
  "cancelling",
  "cancelled",
  "superseded",
  "rejected",
] as const;

/** The most changes a list answers with. */
export const CHANGE_PAGE = 100;

/**
 * The contract's bounds of a pool parameter (`Limits`): a change outside them
 * would be refused by the governance, so the API refuses it first (400).
 */
const MIN_WITHDRAW_DELAY_S = 300;
const MIN_MAX_OVERRIDE_BPS = 10_000;
const MAX_MAX_LOAN_BPS = 10_000;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffff_ffff;

const apr = z.number().int().min(0).max(MAX_APR_BPS);

/** All the pool's parameters, the single-approval limit in whole rupiah and the delay in seconds. */
export const PoolParamsInput = z.strictObject({
  aprBps: z.tuple([apr, apr, apr]),
  maxLoanBps: z.number().int().min(1).max(MAX_MAX_LOAN_BPS),
  singleApprovalLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  maxOverrideBps: z.number().int().min(MIN_MAX_OVERRIDE_BPS).max(UINT16_MAX),
  withdrawDelay: z.number().int().min(MIN_WITHDRAW_DELAY_S).max(UINT32_MAX),
  // Pinned to zero: the pool books no service-fee leg in the ledger, so a
  // non-zero fee would split interest the books never show. A fee needs its
  // own ledger leg first; until then the governance's own bound is not enough.
  serviceFeeBps: z.literal(0),
});
export type PoolParamsInput = z.infer<typeof PoolParamsInput>;

/** The roles a signer can be added with. */
export const SIGNER_ROLE_NAMES = ["officer", "manager", "supervisor"] as const;
const SignerRoleName = z.enum(SIGNER_ROLE_NAMES);

const OffRampAddress = z
  .string()
  .refine((value) => isAddress(value, { strict: false }), "not an address")
  .refine((value) => value.toLowerCase() !== zeroAddress, "zero address");

/** The body of `POST /koperasi/:id/changes`: one shape per kind, nothing else accepted. */
export const ChangeInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("AddSigner"),
    userId: z.uuid(),
    role: SignerRoleName,
  }),
  z.strictObject({ kind: z.literal("RemoveSigner"), userId: z.uuid() }),
  z.strictObject({ kind: z.literal("SetParams"), params: PoolParamsInput }),
  z.strictObject({ kind: z.literal("SetWithdrawalAccount") }),
  z.strictObject({ kind: z.literal("SetOffRamp"), address: OffRampAddress }),
]);
export type ChangeInput = z.infer<typeof ChangeInput>;

const summaryBase = {
  id: z.uuid(),
  status: z.enum(CHANGE_STATUSES),
  /** When the governance lets it run, as an ISO time; null until it has taken the proposal. */
  executableAt: z.iso.datetime().nullable(),
  /** The governance's error name when a call of the change reverted. */
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
};

/**
 * A change as a staff member reads it. `params` is what was asked for:
 * rupiah for amounts, the user (never the wallet) for a signer.
 */
export const ChangeSummary = z.discriminatedUnion("kind", [
  z.object({
    ...summaryBase,
    kind: z.literal("AddSigner"),
    params: z.object({ userId: z.uuid(), role: SignerRoleName }),
  }),
  z.object({
    ...summaryBase,
    kind: z.literal("RemoveSigner"),
    params: z.object({ userId: z.uuid() }),
  }),
  z.object({
    ...summaryBase,
    kind: z.literal("SetParams"),
    params: PoolParamsInput,
  }),
  z.object({
    ...summaryBase,
    kind: z.literal("SetWithdrawalAccount"),
    params: z.object({}),
  }),
  z.object({
    ...summaryBase,
    kind: z.literal("SetOffRamp"),
    params: z.object({ address: z.string() }),
  }),
]);
export type ChangeSummary = z.infer<typeof ChangeSummary>;

/** One change, with what each signer has done. */
export const ChangeDetail = z.intersection(
  ChangeSummary,
  z.object({
    signing: z.object({
      manager: SigningState,
      supervisor: SigningState,
      /** A signer has signed the cancellation. */
      cancel: SigningState,
    }),
  }),
);
export type ChangeDetail = z.infer<typeof ChangeDetail>;

export const ChangeList = z.object({
  changes: z.array(ChangeSummary).max(CHANGE_PAGE),
});
export type ChangeList = z.infer<typeof ChangeList>;

/** The answer to `POST /koperasi/:id/changes`: the change, waiting for its signatures. */
export const ChangeCreated = z.object({
  id: z.uuid(),
  kind: z.enum(CHANGE_KINDS),
  status: z.literal("signing"),
});
export type ChangeCreated = z.infer<typeof ChangeCreated>;
