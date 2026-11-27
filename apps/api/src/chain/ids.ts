import { randomBytes } from "node:crypto";
import { canonicalJson } from "@lokartha/shared";
import {
  encodeAbiParameters,
  type Hex,
  keccak256,
  stringToBytes,
  toHex,
} from "viem";

const SALT_BYTES = 32;

/** The on-chain loan id: `keccak256(utf8(applicationRef))`. The ref is random, so the id links to no identity. */
export function loanIdOf(applicationRef: string): Hex {
  return keccak256(stringToBytes(applicationRef));
}

/** A fresh 32-byte commitment salt. Store it encrypted; it never goes on chain. */
export function newSalt(): Hex {
  return toHex(randomBytes(SALT_BYTES));
}

/**
 * `keccak256(abi.encode(salt, keccak256(utf8(canonicalJson(preimage)))))`.
 * Without the salt, nothing on chain can be recomputed from the preimage.
 */
export function saltedCommitment(salt: Hex, preimage: unknown): Hex {
  const preimageHash = keccak256(stringToBytes(canonicalJson(preimage)));
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }],
      [salt, preimageHash],
    ),
  );
}
