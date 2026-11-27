import { randomBytes } from "node:crypto";
import {
  type Address,
  getAddress,
  type Hex,
  isHex,
  recoverTypedDataAddress,
  toHex,
} from "viem";
import type { ApiConfig } from "../config";
import { ApiError } from "../errors";
import { toJson } from "../relayer/jobs";

/**
 * What the loan approvals (M3c, M3d) and the pool-level approvals (M3e) share:
 * the EIP-712 shape a pool's governance verifies, and the checks on a
 * signature that comes in.
 */

/** How long a signer has to sign what the API prepared, and the pool to take it. */
export const APPROVAL_TTL_S = 15 * 60;
/** A preparation with less time left than this is not handed out again: the signer could not sign it in time. */
export const APPROVAL_REUSE_MARGIN_S = 5 * 60;
const NONCE_BYTES = 32;
const MAX_UINT256 = 2n ** 256n - 1n;
const DECIMAL = /^\d{1,78}$/;
const SIGNATURE_BYTES = 65;

/** The EIP-712 domain name and version of a pool's governance, as the contract defines them. */
const DOMAIN = { name: "Lokartha Pool Governance", version: "1" } as const;
const APPROVAL_TYPES = {
  Approval: [
    { name: "pool", type: "address" },
    { name: "action", type: "uint8" },
    { name: "subject", type: "bytes32" },
    { name: "paramsHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** The typed data of one approval, as viem signs and recovers it. */
export interface ApprovalTypedData {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
  types: typeof APPROVAL_TYPES;
  primaryType: "Approval";
  message: {
    pool: Address;
    action: number;
    subject: Hex;
    paramsHash: Hex;
    nonce: bigint;
    deadline: bigint;
  };
}

export interface TypedDataFields {
  pool: Address;
  governance: Address;
  /** The contract's `Action` enum value. */
  action: number;
  subject: Hex;
  paramsHash: Hex;
  nonce: bigint;
  deadline: bigint;
}

/** The `Approval` typed data under the domain of the pool's own governance. */
export function buildApprovalTypedData(
  chainId: ApiConfig["chain"]["chainId"],
  fields: TypedDataFields,
): ApprovalTypedData {
  return {
    domain: {
      ...DOMAIN,
      chainId,
      verifyingContract: fields.governance,
    },
    types: APPROVAL_TYPES,
    primaryType: "Approval",
    message: {
      pool: fields.pool,
      action: fields.action,
      subject: fields.subject,
      paramsHash: fields.paramsHash,
      nonce: fields.nonce,
      deadline: fields.deadline,
    },
  };
}

/** JSON for the wallet: the uint256 values are decimal strings. */
export const serializableTypedData = (typedData: ApprovalTypedData): unknown =>
  toJson(typedData);

/** A random uint256 for a new preparation, as a decimal string. */
export const newNonce = (): string =>
  BigInt(toHex(randomBytes(NONCE_BYTES))).toString();

/** 422: the signature is not the caller's, or not for a role they hold. */
export const signerMismatch = (): ApiError =>
  new ApiError(422, "APPROVAL_SIGNER_MISMATCH");

/**
 * The nonce and signature of a request, parsed. 400 `INVALID_REQUEST` for a
 * nonce that is no uint256, 422 `APPROVAL_SIGNER_MISMATCH` for a signature that
 * is not 65 bytes of hex.
 */
export function parseSigningInput(input: {
  nonce: string;
  signature: string;
}): { nonce: bigint; signature: Hex } {
  if (!DECIMAL.test(input.nonce) || BigInt(input.nonce) > MAX_UINT256) {
    throw new ApiError(400, "INVALID_REQUEST");
  }
  if (
    !isHex(input.signature) ||
    input.signature.length !== 2 + SIGNATURE_BYTES * 2
  ) {
    throw signerMismatch();
  }
  return { nonce: BigInt(input.nonce), signature: input.signature };
}

/** The signer the signature recovers to, or undefined for a malformed one. */
export async function recoverSigner(
  typedData: ApprovalTypedData,
  signature: Hex,
): Promise<Address | undefined> {
  try {
    return getAddress(
      await recoverTypedDataAddress({ ...typedData, signature }),
    );
  } catch {
    return undefined;
  }
}
