import { describe, expect, it } from "vitest";
import { ABI_REFS, abiOf, decodeArgs, toJson } from "./jobs";

describe("abiOf", () => {
  it("maps every symbolic name to an ABI", () => {
    for (const ref of Object.keys(ABI_REFS)) {
      expect(abiOf(ref).length).toBeGreaterThan(0);
    }
  });

  it("rejects a name it does not know, including inherited ones", () => {
    expect(() => abiOf("nope")).toThrow("unknown abi_ref");
    expect(() => abiOf("toString")).toThrow("unknown abi_ref");
  });
});

describe("args codec", () => {
  const abi = ABI_REFS.attestationRegistry;
  const record = {
    applicationRef: `0x${"11".repeat(32)}`,
    commitment: `0x${"22".repeat(32)}`,
    periodEnd: 1_700_000_000n,
    nullifier: `0x${"33".repeat(32)}`,
    verifierKind: 0,
    deadline: 2n ** 200n,
  };

  it("stores bigints as decimal strings", () => {
    expect(toJson([record, "0xab"])).toEqual([
      { ...record, periodEnd: "1700000000", deadline: (2n ** 200n).toString() },
      "0xab",
    ]);
  });

  it("restores integers by their ABI type, through a tuple", () => {
    const stored = toJson([record, "0xab"]);
    const [input, signature] = decodeArgs(abi, "record", stored);
    expect(input).toEqual({ ...record, verifierKind: 0n });
    expect(signature).toBe("0xab");
  });

  it("leaves a string argument alone even when it looks like a number", () => {
    const abiWithString = [
      {
        type: "function",
        name: "f",
        stateMutability: "nonpayable",
        inputs: [
          { name: "label", type: "string" },
          { name: "amounts", type: "uint256[]" },
        ],
        outputs: [],
      },
    ] as const;
    expect(decodeArgs(abiWithString, "f", ["123", ["1", "2"]])).toEqual([
      "123",
      [1n, 2n],
    ]);
  });

  it("rejects a function or arity the ABI does not have", () => {
    expect(() => decodeArgs(abi, "nope", [])).toThrow("not in the ABI");
    expect(() => decodeArgs(abi, "record", [])).toThrow("not in the ABI");
  });
});
