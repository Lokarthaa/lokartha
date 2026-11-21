import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const hex = (byte: string): string => byte.repeat(64);

const VALID_ENV = {
  DATABASE_URL: "postgres://lokartha:pw@127.0.0.1:54320/lokartha",
  PRIVY_APP_ID: "app-id",
  PRIVY_VERIFICATION_KEY: "key",
  NULLIFIER_HMAC_KEY: hex("1"),
  ACCOUNT_FINGERPRINT_HMAC_KEY: hex("2"),
  COLUMN_ENCRYPTION_KEY: hex("3"),
  DEV_WITNESS_BANK_ADDRESS: "0x1111111111111111111111111111111111111111",
  DEV_WITNESS_QRIS_ADDRESS: "0x2222222222222222222222222222222222222222",
  DEV_WITNESS_HR_ADDRESS: "0x3333333333333333333333333333333333333333",
  DEV_WITNESS_IDEB_ADDRESS: "0x4444444444444444444444444444444444444444",
};

describe("loadConfig", () => {
  it("names every missing required variable", () => {
    expect(() => loadConfig({})).toThrow(
      new RegExp(
        [
          "DATABASE_URL",
          "PRIVY_APP_ID",
          "PRIVY_VERIFICATION_KEY",
          "NULLIFIER_HMAC_KEY",
          "ACCOUNT_FINGERPRINT_HMAC_KEY",
          "COLUMN_ENCRYPTION_KEY",
          "DEV_WITNESS_BANK_ADDRESS",
          "DEV_WITNESS_QRIS_ADDRESS",
          "DEV_WITNESS_HR_ADDRESS",
          "DEV_WITNESS_IDEB_ADDRESS",
        ].join("[\\s\\S]*"),
      ),
    );
  });

  it("applies defaults and parses optional lists", () => {
    const config = loadConfig(VALID_ENV);
    expect(config.port).toBe(4000);
    expect(config.host).toBe("127.0.0.1");
    expect(config.databaseUrlIcs).toBeUndefined();
    expect(config.adminPrivyDids).toEqual([]);
    expect(config.corsOrigins).toEqual([]);
    expect(config.allowUnsafeDbLogin).toBe(false);
    expect(config.nullifierKey).toBeInstanceOf(Uint8Array);
    expect(config.nullifierKey).toHaveLength(32);
    expect(config.devWitnesses.payroll).toBe(
      "0x3333333333333333333333333333333333333333",
    );
  });

  it("reads overrides and comma lists", () => {
    const config = loadConfig({
      ...VALID_ENV,
      API_PORT: "4500",
      API_HOST: "0.0.0.0",
      DATABASE_URL_ICS: "postgres://ics@127.0.0.1/lokartha",
      ADMIN_PRIVY_DIDS: "did:privy:a, did:privy:b,",
      API_CORS_ORIGINS: "http://localhost:3000,https://app.example.test",
    });
    expect(config.port).toBe(4500);
    expect(config.host).toBe("0.0.0.0");
    expect(config.databaseUrlIcs).toBe("postgres://ics@127.0.0.1/lokartha");
    expect(config.adminPrivyDids).toEqual(["did:privy:a", "did:privy:b"]);
    expect(config.corsOrigins).toEqual([
      "http://localhost:3000",
      "https://app.example.test",
    ]);
  });

  it.each([
    ["true", true],
    ["false", false],
    ["1", false],
    ["TRUE", false],
  ])("reads ALLOW_UNSAFE_DB_LOGIN=%s as %s", (value, expected) => {
    expect(
      loadConfig({ ...VALID_ENV, ALLOW_UNSAFE_DB_LOGIN: value })
        .allowUnsafeDbLogin,
    ).toBe(expected);
  });

  it("decodes 32-byte keys from base64 as well as hex", () => {
    const base64 = Buffer.alloc(32, 7).toString("base64");
    const config = loadConfig({ ...VALID_ENV, COLUMN_ENCRYPTION_KEY: base64 });
    expect(Array.from(config.columnKey)).toEqual(Array(32).fill(7));
  });

  it("rejects keys of the wrong length or encoding", () => {
    expect(() =>
      loadConfig({ ...VALID_ENV, NULLIFIER_HMAC_KEY: "abcd" }),
    ).toThrow(/NULLIFIER_HMAC_KEY/);
    expect(() =>
      loadConfig({ ...VALID_ENV, COLUMN_ENCRYPTION_KEY: "not a key!" }),
    ).toThrow(/COLUMN_ENCRYPTION_KEY/);
  });

  it("rejects an invalid witness address", () => {
    expect(() =>
      loadConfig({ ...VALID_ENV, DEV_WITNESS_BANK_ADDRESS: "0x123" }),
    ).toThrow(/DEV_WITNESS_BANK_ADDRESS/);
  });

  it("rejects an invalid port", () => {
    expect(() => loadConfig({ ...VALID_ENV, API_PORT: "99999" })).toThrow(
      /API_PORT/,
    );
  });

  it("throws when two of the HMAC and encryption keys are equal", () => {
    expect(() =>
      loadConfig({
        ...VALID_ENV,
        ACCOUNT_FINGERPRINT_HMAC_KEY: VALID_ENV.NULLIFIER_HMAC_KEY,
      }),
    ).toThrow(/distinct/);
    expect(() =>
      loadConfig({
        ...VALID_ENV,
        COLUMN_ENCRYPTION_KEY: Buffer.alloc(32, 0x11).toString("base64"),
      }),
    ).toThrow(/distinct/);
  });

  it("does not echo secret values in errors", () => {
    const secret = "supersecretvalue";
    let message = "";
    try {
      loadConfig({ ...VALID_ENV, NULLIFIER_HMAC_KEY: secret });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("NULLIFIER_HMAC_KEY");
    expect(message).not.toContain(secret);
  });

  it.each([
    ["64 characters that are not hex", "g".repeat(64)],
    ["44 characters without padding", "A".repeat(44)],
    ["63 hex characters", "a".repeat(63)],
    ["65 hex characters", "a".repeat(65)],
  ])("rejects a key of %s", (_label, value) => {
    expect(() =>
      loadConfig({ ...VALID_ENV, COLUMN_ENCRYPTION_KEY: value }),
    ).toThrow(/COLUMN_ENCRYPTION_KEY/);
  });

  it("rejects a mixed-case address with a bad checksum", () => {
    expect(() =>
      loadConfig({
        ...VALID_ENV,
        DEV_WITNESS_BANK_ADDRESS: "0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      }),
    ).toThrow(/DEV_WITNESS_BANK_ADDRESS/);
  });

  it("accepts a correctly checksummed address", () => {
    const config = loadConfig({
      ...VALID_ENV,
      DEV_WITNESS_BANK_ADDRESS: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    });
    expect(config.devWitnesses.bank).toBe(
      "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    );
  });

  it("reports missing and invalid variables in one error", () => {
    const { DATABASE_URL: _omitted, ...rest } = VALID_ENV;
    expect(() => loadConfig({ ...rest, API_PORT: "99999" })).toThrow(
      /Missing[\s\S]*DATABASE_URL[\s\S]*Invalid[\s\S]*API_PORT/,
    );
  });

  it("unescapes literal \\n sequences in the Privy verification key", () => {
    const config = loadConfig({
      ...VALID_ENV,
      PRIVY_VERIFICATION_KEY: "-----BEGIN-----\\nabc\\n-----END-----",
    });
    expect(config.privyVerificationKey).toBe(
      "-----BEGIN-----\nabc\n-----END-----",
    );
  });
});
