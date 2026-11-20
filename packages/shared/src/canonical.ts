import { keccak256, stringToBytes } from "viem";

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serialize(value: unknown, path: string): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return JSON.stringify(value.toString());
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson: non-finite number at ${path}`);
      }
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i++) {
          items.push(serialize(value[i], `${path}[${i}]`));
        }
        return `[${items.join(",")}]`;
      }
      if (!isPlainObject(value)) {
        throw new TypeError(`canonicalJson: non-plain object at ${path}`);
      }
      const entries = Object.entries(value).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const fields = entries.map(
        ([key, val]) =>
          `${JSON.stringify(key)}:${serialize(val, `${path}.${key}`)}`,
      );
      return `{${fields.join(",")}}`;
    }
    default:
      throw new TypeError(
        `canonicalJson: unsupported ${typeof value} at ${path}`,
      );
  }
}

/**
 * Deterministic JSON: keys sorted recursively, bigint serialized as a decimal
 * string. Throws TypeError on values with no canonical form (NaN, Infinity,
 * undefined, functions, symbols, Date, Map, Set and other non-plain objects).
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, "$");
}

/** keccak256 over the UTF-8 bytes of the canonical JSON. */
export function hashCanonical(value: unknown): `0x${string}` {
  return keccak256(stringToBytes(canonicalJson(value)));
}
