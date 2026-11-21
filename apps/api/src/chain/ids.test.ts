import { hashCanonical } from "@lokartha/shared";
import { encodeAbiParameters, keccak256, stringToBytes } from "viem";
import { describe, expect, it } from "vitest";
import { loanIdOf, newSalt, saltedCommitment } from "./ids";

const SALT_A = `0x${"11".repeat(32)}` as const;
const SALT_B = `0x${"22".repeat(32)}` as const;

describe("loanIdOf", () => {
  it("is the keccak256 of the UTF-8 application ref", () => {
    expect(loanIdOf("abc")).toBe(keccak256(stringToBytes("abc")));
  });
});

describe("saltedCommitment", () => {
  const preimage = { applicationId: "a1", amount: 5_000_000n };

  it("hashes abi.encode(salt, keccak256(canonicalJson(preimage)))", () => {
    const expected = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }],
        [SALT_A, hashCanonical(preimage)],
      ),
    );
    expect(saltedCommitment(SALT_A, preimage)).toBe(expected);
  });

  it("matches a pinned vector computed with cast", () => {
    // cast keccak '{"amount":"5000000","applicationId":"a1"}' gives the preimage
    // hash 0xb0b5...94e3; cast keccak $(cast abi-encode "f(bytes32,bytes32)" salt hash)
    // gives the commitment.
    expect(saltedCommitment(SALT_A, preimage)).toBe(
      "0x9d56ee7cacc59e3040d980eb8614f9768b9dc8236ccd246c8c3a93cca352d13c",
    );
  });

  it("changes when the salt changes", () => {
    expect(saltedCommitment(SALT_A, preimage)).not.toBe(
      saltedCommitment(SALT_B, preimage),
    );
  });

  it("does not depend on object key order", () => {
    expect(saltedCommitment(SALT_A, { b: 1, a: 2 })).toBe(
      saltedCommitment(SALT_A, { a: 2, b: 1 }),
    );
  });

  it("cannot be recomputed from the preimage hash alone", () => {
    expect(saltedCommitment(SALT_A, preimage)).not.toBe(
      hashCanonical(preimage),
    );
  });
});

describe("newSalt", () => {
  it("returns 32 random bytes", () => {
    expect(newSalt()).toMatch(/^0x[0-9a-f]{64}$/);
    expect(newSalt()).not.toBe(newSalt());
  });
});
