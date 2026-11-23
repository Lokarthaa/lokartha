import { toUnits } from "@lokartha/shared";
import {
  type Address,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isAddress,
  keccak256,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import { CHANGE_KINDS } from "../db/schema";
import type { ApprovalSpec } from "./pool-approvals";

export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** The roles a signer can be added with, and the contract's `SignerRole` values. */
export const SIGNER_ROLE_CODES = {
  officer: 1,
  manager: 2,
  supervisor: 3,
} as const;
export type ChangeSignerRole = keyof typeof SIGNER_ROLE_CODES;

/**
 * The contract's bounds of a pool parameter (`Limits`): a change outside them
 * would be refused by the governance, so the API refuses it first (400).
 */
const MAX_APR_BPS = 3600;
const MAX_SERVICE_FEE_BPS = 2000;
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
  serviceFeeBps: z.number().int().min(0).max(MAX_SERVICE_FEE_BPS),
});
export type PoolParamsInput = z.infer<typeof PoolParamsInput>;

const SignerRoleName = z.enum(["officer", "manager", "supervisor"]);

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

/** The position of a kind in the contract's `ChangeKind`. */
export const kindCode = (kind: ChangeKind): number =>
  CHANGE_KINDS.indexOf(kind);

const PARAMS_TUPLE = {
  type: "tuple",
  components: [
    { name: "aprBps", type: "uint16[3]" },
    { name: "maxLoanBps", type: "uint16" },
    { name: "singleApprovalLimit", type: "uint256" },
    { name: "maxOverrideBps", type: "uint16" },
    { name: "withdrawDelay", type: "uint32" },
    { name: "serviceFeeBps", type: "uint16" },
  ],
} as const;

/** `abi.encode` of a validated parameter set, with the limit in token units. */
export function paramsPayload(params: PoolParamsInput): Hex {
  return encodeAbiParameters(
    [PARAMS_TUPLE],
    [{ ...params, singleApprovalLimit: toUnits(params.singleApprovalLimit) }],
  );
}

export const signerPayload = (account: Address, role: ChangeSignerRole): Hex =>
  encodeAbiParameters(
    [{ type: "address" }, { type: "uint8" }],
    [account, SIGNER_ROLE_CODES[role]],
  );
export const addressPayload = (account: Address): Hex =>
  encodeAbiParameters([{ type: "address" }], [account]);
export const refPayload = (ref: Hex): Hex =>
  encodeAbiParameters([{ type: "bytes32" }], [ref]);

/** The address an `AddSigner`, `RemoveSigner` or `SetOffRamp` payload names. */
export function payloadAddress(kind: ChangeKind, payload: Hex): Address {
  const types =
    kind === "AddSigner"
      ? ([{ type: "address" }, { type: "uint8" }] as const)
      : ([{ type: "address" }] as const);
  const [account] = decodeAbiParameters(types, payload);
  return getAddress(account);
}

/** The reference a `SetWithdrawalAccount` payload names. */
export const payloadRef = (payload: Hex): Hex =>
  decodeAbiParameters([{ type: "bytes32" }], payload)[0];

/**
 * What the manager and the supervisor sign to propose a change: its kind and
 * the hash of its payload, the way the governance hashes them. Built from the
 * stored row, never from a request.
 */
export function changeApproval(row: {
  kind: string;
  payload: string;
}): ApprovalSpec {
  return {
    subjectHex: keccak256(
      encodeAbiParameters(
        [{ type: "uint8" }, { type: "bytes32" }],
        [kindCode(row.kind as ChangeKind), keccak256(row.payload as Hex)],
      ),
    ),
    paramsHash: zeroHash,
  };
}

/** What a signer signs to cancel a pending change: its id on chain, and no parameters. */
export function cancelChangeApproval(row: {
  changeId: string | null;
}): ApprovalSpec {
  if (!row.changeId)
    throw new Error("a change without an id cannot be cancelled");
  return { subjectHex: row.changeId as Hex, paramsHash: zeroHash };
}
