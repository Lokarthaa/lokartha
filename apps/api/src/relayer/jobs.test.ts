import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Hex,
  type Log,
  type TransactionReceipt,
} from "viem";
import { describe, expect, it } from "vitest";
import { ABI_REFS, abiOf, compactReceipt, decodeArgs, toJson } from "./jobs";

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

describe("compactReceipt", () => {
  const TOKEN: Address = getAddress(
    "0x00000000000000000000000000000000000000a1",
  );
  const POOL: Address = getAddress(
    "0x00000000000000000000000000000000000000b2",
  );
  const ALICE: Address = getAddress(
    "0x00000000000000000000000000000000000000c3",
  );
  const REF = `0x${"44".repeat(32)}` as Hex;

  /** A log of `eventName` from `address`, encoded like a node would. */
  function logOf(
    abi: Abi,
    address: Address,
    eventName: string,
    args: Record<string, unknown>,
  ): Log {
    const event = abi.find(
      (item) => item.type === "event" && item.name === eventName,
    );
    if (event?.type !== "event") throw new Error("no such event");
    const unindexed = event.inputs.filter((input) => !input.indexed);
    return {
      address,
      topics: encodeEventTopics({ abi, eventName, args } as never),
      data: encodeAbiParameters(
        unindexed,
        unindexed.map((input) => args[input.name ?? ""]),
      ),
    } as Log;
  }

  it("decodes the events of every ABI, each with its emitter's address", () => {
    // What a mint to a pool leaves behind: the token's Transfer, then the pool's Funded.
    const receipt = {
      blockNumber: 12n,
      status: "success",
      logs: [
        logOf(ABI_REFS.mockIdrx, TOKEN, "Transfer", {
          from: TOKEN,
          to: POOL,
          value: 500n,
        }),
        logOf(ABI_REFS.koperasiPool, POOL, "Funded", {
          amount: 500n,
          ref: REF,
        }),
      ],
    } as unknown as TransactionReceipt;

    expect(compactReceipt(receipt, 1_700_000_000)).toEqual({
      blockNumber: 12,
      blockTimestamp: 1_700_000_000,
      status: "success",
      logs: [
        {
          address: TOKEN,
          eventName: "Transfer",
          args: { from: TOKEN, to: POOL, value: "500" },
        },
        {
          address: POOL,
          eventName: "Funded",
          args: { amount: "500", ref: REF },
        },
      ],
    });
  });

  it("drops logs that match no known event", () => {
    const receipt = {
      blockNumber: 1n,
      status: "success",
      logs: [{ address: ALICE, topics: [`0x${"99".repeat(32)}`], data: "0x" }],
    } as unknown as TransactionReceipt;
    expect(compactReceipt(receipt, 1).logs).toEqual([]);
  });
});
