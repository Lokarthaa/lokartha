import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

const VERSION_PREFIX = "v1:";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  }
}

/**
 * Encrypts a JSON value with AES-256-GCM and a fresh random IV. The result is
 * `v1:` followed by base64(iv ‖ ciphertext ‖ tag).
 */
export function encryptJson(key: Uint8Array, value: unknown): string {
  assertKey(key);
  const plaintext = JSON.stringify(value);
  if (plaintext === undefined) {
    throw new Error("Value is not JSON-serializable");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const blob = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
  return `${VERSION_PREFIX}${blob.toString("base64")}`;
}

/** Reverses `encryptJson`. Throws on an unknown version, bad length, wrong key or tampering. */
export function decryptJson<T>(key: Uint8Array, blob: string): T {
  assertKey(key);
  if (!blob.startsWith(VERSION_PREFIX)) {
    throw new Error("Unknown ciphertext version");
  }
  const raw = Buffer.from(blob.slice(VERSION_PREFIX.length), "base64");
  if (raw.length <= IV_BYTES + TAG_BYTES) {
    throw new Error("Ciphertext too short");
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

/** HMAC-SHA256 of `value`, as lowercase hex. */
export function hmacHex(key: Uint8Array, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

/** SHA-256 of the UTF-8 bytes of `value`, as lowercase hex. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
