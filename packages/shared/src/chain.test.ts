import { describe, expect, it } from "vitest";
import { BASE_SEPOLIA_CHAIN_ID } from "./index";

describe("chain constants", () => {
  it("targets Base Sepolia", () => {
    expect(BASE_SEPOLIA_CHAIN_ID).toBe(84532);
  });
});
