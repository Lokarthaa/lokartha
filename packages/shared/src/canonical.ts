import { keccak256, stringToBytes } from "viem";

function normalize(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = (value as Record<string, unknown>)[key];
    }
    return sorted;
  }
  return value;
}

/** Deterministic JSON: keys sorted recursively, bigint serialized as string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, normalize);
}

/** keccak256 over the UTF-8 bytes of the canonical JSON. */
export function hashCanonical(value: unknown): `0x${string}` {
  return keccak256(stringToBytes(canonicalJson(value)));
}
