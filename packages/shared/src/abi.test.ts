import { describe, expect, it } from "vitest";
import { koperasiPoolAbi, mockIdrxAbi } from "./index";

const hasFunction = (
  abi: readonly { type: string; name?: string }[],
  name: string,
) => abi.some((item) => item.type === "function" && item.name === name);

describe("contract abis", () => {
  it("exposes the pool disburse function", () => {
    expect(hasFunction(koperasiPoolAbi, "disburse")).toBe(true);
  });

  it("exposes the token mintToPool function", () => {
    expect(hasFunction(mockIdrxAbi, "mintToPool")).toBe(true);
  });
});
