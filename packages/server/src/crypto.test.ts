import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptJson, encryptJson, hmacHex, sha256Hex } from "./crypto";

const key = randomBytes(32);

describe("encryptJson / decryptJson", () => {
  it("round-trips a value", () => {
    const value = {
      name: "Warung Sari",
      amounts: [1, 2, 3],
      nested: { ok: true },
    };
    expect(decryptJson(key, encryptJson(key, value))).toEqual(value);
  });

  it("produces a v1-prefixed blob that differs on every call", () => {
    const first = encryptJson(key, { a: 1 });
    const second = encryptJson(key, { a: 1 });
    expect(first.startsWith("v1:")).toBe(true);
    expect(first).not.toBe(second);
  });

  it("does not leak the plaintext into the blob", () => {
    const blob = encryptJson(key, { secret: "plaintext-marker" });
    expect(Buffer.from(blob.slice(3), "base64").toString("utf8")).not.toContain(
      "plaintext-marker",
    );
  });

  it("throws when the blob was tampered with", () => {
    const blob = encryptJson(key, { a: 1 });
    const raw = Buffer.from(blob.slice(3), "base64");
    const last = raw.length - 1;
    raw[last] = (raw[last] ?? 0) ^ 0x01;
    expect(() => decryptJson(key, `v1:${raw.toString("base64")}`)).toThrow();
  });

  it("throws when a byte in the IV is flipped", () => {
    const blob = encryptJson(key, { a: 1 });
    const raw = Buffer.from(blob.slice(3), "base64");
    raw[0] = (raw[0] ?? 0) ^ 0x01;
    expect(() => decryptJson(key, `v1:${raw.toString("base64")}`)).toThrow();
  });

  it("throws when a byte in the ciphertext is flipped", () => {
    const blob = encryptJson(key, { a: 1 });
    const raw = Buffer.from(blob.slice(3), "base64");
    raw[12] = (raw[12] ?? 0) ^ 0x01;
    expect(() => decryptJson(key, `v1:${raw.toString("base64")}`)).toThrow();
  });

  it("throws when the blob is truncated by one byte", () => {
    const blob = encryptJson(key, { a: 1 });
    const raw = Buffer.from(blob.slice(3), "base64");
    const truncated = raw.subarray(0, raw.length - 1);
    expect(() =>
      decryptJson(key, `v1:${truncated.toString("base64")}`),
    ).toThrow();
  });

  it("throws when decrypting with another key", () => {
    const blob = encryptJson(key, { a: 1 });
    expect(() => decryptJson(randomBytes(32), blob)).toThrow();
  });

  it("throws on an unknown version prefix", () => {
    const blob = encryptJson(key, { a: 1 });
    expect(() => decryptJson(key, `v2:${blob.slice(3)}`)).toThrow();
    expect(() => decryptJson(key, blob.slice(3))).toThrow();
  });

  it("throws on a blob that is too short", () => {
    expect(() => decryptJson(key, "v1:AAAA")).toThrow();
    expect(() => decryptJson(key, "v1:")).toThrow();
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => encryptJson(randomBytes(16), { a: 1 })).toThrow();
    expect(() => decryptJson(randomBytes(16), "v1:AAAA")).toThrow();
  });
});

describe("hmacHex", () => {
  it("matches RFC 4231 test case 2 for HMAC-SHA256", () => {
    const mac = hmacHex(
      new TextEncoder().encode("Jefe"),
      "what do ya want for nothing?",
    );
    expect(mac).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  it("depends on the key", () => {
    expect(hmacHex(randomBytes(32), "x")).not.toBe(
      hmacHex(randomBytes(32), "x"),
    );
  });
});

describe("sha256Hex", () => {
  it("hashes the UTF-8 bytes to 64 lowercase hex characters", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
