import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const hex = (byte: string): string => byte.repeat(64);
const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

const deploymentsDir = mkdtempSync(join(tmpdir(), "config-test-"));
const DEPLOYMENTS_FILE = join(deploymentsDir, "31337.json");
const deploymentsFor = (chainId: number): string =>
  JSON.stringify({
    chainId,
    mockIdrx: addr(1),
    attestationRegistry: addr(2),
    koperasiPoolImplementation: addr(3),
    poolGovernanceImplementation: addr(4),
    koperasiPoolFactory: addr(5),
    deployer: addr(6),
    relayer: addr(7),
    attestor: addr(8),
    scorer: addr(9),
    bridge: addr(10),
    roleAdmin: addr(11),
  });
writeFileSync(DEPLOYMENTS_FILE, deploymentsFor(31337));
const SEPOLIA_DEPLOYMENTS_FILE = join(deploymentsDir, "84532.json");
writeFileSync(SEPOLIA_DEPLOYMENTS_FILE, deploymentsFor(84532));
afterAll(() => rmSync(deploymentsDir, { recursive: true, force: true }));

const VALID_ENV = {
  CHAIN_RPC_URL: "http://127.0.0.1:8545",
  CHAIN_ID: "31337",
  DEPLOYMENTS_FILE,
  FEE_RECIPIENT_ADDRESS: "0x5555555555555555555555555555555555555555",
  RELAYER_PRIVATE_KEY: `0x${hex("a")}`,
  ATTESTOR_PRIVATE_KEY: `0x${hex("b")}`,
  SCORER_PRIVATE_KEY: `0x${hex("c")}`,
  BRIDGE_PRIVATE_KEY: `0x${hex("d")}`,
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
          "CHAIN_RPC_URL",
          "CHAIN_ID",
          "DEPLOYMENTS_FILE",
          "FEE_RECIPIENT_ADDRESS",
          "RELAYER_PRIVATE_KEY",
          "ATTESTOR_PRIVATE_KEY",
          "SCORER_PRIVATE_KEY",
          "BRIDGE_PRIVATE_KEY",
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

  it.each([
    [undefined, false],
    ["", false],
    ["true", true],
    ["false", false],
    ["1", false],
    ["TRUE", false],
  ])("reads ALLOW_SIM_CLOCK=%s as %s", (value, expected) => {
    expect(
      loadConfig({ ...VALID_ENV, ALLOW_SIM_CLOCK: value }).allowSimClock,
    ).toBe(expected);
  });

  it("accepts ALLOW_SIM_CLOCK=true only on the local chain", () => {
    const sepolia = {
      ...VALID_ENV,
      CHAIN_ID: "84532",
      DEPLOYMENTS_FILE: SEPOLIA_DEPLOYMENTS_FILE,
    };
    expect(() => loadConfig({ ...sepolia, ALLOW_SIM_CLOCK: "true" })).toThrow(
      /ALLOW_SIM_CLOCK/,
    );
    expect(loadConfig({ ...sepolia, ALLOW_SIM_CLOCK: "" }).allowSimClock).toBe(
      false,
    );
    expect(
      loadConfig({ ...sepolia, ALLOW_SIM_CLOCK: "false" }).allowSimClock,
    ).toBe(false);
    expect(
      loadConfig({ ...VALID_ENV, ALLOW_SIM_CLOCK: "true" }).allowSimClock,
    ).toBe(true);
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

  describe("chain", () => {
    it("builds the chain config with the default relayer poll interval", () => {
      const config = loadConfig(VALID_ENV);
      expect(config.chain.rpcUrl).toBe("http://127.0.0.1:8545");
      expect(config.chain.chainId).toBe(31337);
      expect(config.chain.feeRecipient).toBe(VALID_ENV.FEE_RECIPIENT_ADDRESS);
      expect(config.chain.keys.relayer).toBe(VALID_ENV.RELAYER_PRIVATE_KEY);
      expect(config.chain.deployments.factory).toBe(addr(5));
      expect(config.relayerPollMs).toBe(2000);
    });

    it("reads RELAYER_POLL_MS", () => {
      expect(
        loadConfig({ ...VALID_ENV, RELAYER_POLL_MS: "500" }).relayerPollMs,
      ).toBe(500);
      expect(() => loadConfig({ ...VALID_ENV, RELAYER_POLL_MS: "0" })).toThrow(
        /RELAYER_POLL_MS/,
      );
    });

    it("reads SWEEP_INTERVAL_MS, 15 seconds when empty", () => {
      expect(loadConfig(VALID_ENV).sweepIntervalMs).toBe(15_000);
      expect(
        loadConfig({ ...VALID_ENV, SWEEP_INTERVAL_MS: "5000" }).sweepIntervalMs,
      ).toBe(5000);
      expect(() =>
        loadConfig({ ...VALID_ENV, SWEEP_INTERVAL_MS: "0" }),
      ).toThrow(/SWEEP_INTERVAL_MS/);
    });

    it("waits for one confirmation on the local chain and three elsewhere", () => {
      expect(loadConfig(VALID_ENV).chainConfirmations).toBe(1);
      const sepolia = {
        ...VALID_ENV,
        CHAIN_ID: "84532",
        DEPLOYMENTS_FILE: SEPOLIA_DEPLOYMENTS_FILE,
      };
      expect(loadConfig(sepolia).chainConfirmations).toBe(3);
      expect(
        loadConfig({ ...sepolia, CHAIN_CONFIRMATIONS: "5" }).chainConfirmations,
      ).toBe(5);
      expect(
        loadConfig({ ...VALID_ENV, CHAIN_CONFIRMATIONS: "2" })
          .chainConfirmations,
      ).toBe(2);
    });

    it("rejects CHAIN_CONFIRMATIONS that is not a positive integer", () => {
      for (const bad of ["0", "-1", "1.5", "many"]) {
        expect(() =>
          loadConfig({ ...VALID_ENV, CHAIN_CONFIRMATIONS: bad }),
        ).toThrow(/CHAIN_CONFIRMATIONS/);
      }
    });

    it("rejects two equal role keys", () => {
      expect(() =>
        loadConfig({
          ...VALID_ENV,
          SCORER_PRIVATE_KEY: VALID_ENV.RELAYER_PRIVATE_KEY,
        }),
      ).toThrow(/distinct/);
      expect(() =>
        loadConfig({
          ...VALID_ENV,
          BRIDGE_PRIVATE_KEY: `0x${hex("b").toUpperCase()}`,
        }),
      ).toThrow(/distinct/);
    });

    it("rejects well-known anvil keys outside chain 31337", () => {
      const anvilRelayer =
        "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
      expect(() =>
        loadConfig({
          ...VALID_ENV,
          CHAIN_ID: "84532",
          RELAYER_PRIVATE_KEY: anvilRelayer,
        }),
      ).toThrow(/RELAYER_PRIVATE_KEY[\s\S]*anvil/);
      expect(
        loadConfig({ ...VALID_ENV, RELAYER_PRIVATE_KEY: anvilRelayer }).chain
          .keys.relayer,
      ).toBe(anvilRelayer);
    });

    it("rejects a malformed private key without echoing it", () => {
      const secret = "0xnot-a-key";
      let message = "";
      try {
        loadConfig({ ...VALID_ENV, RELAYER_PRIVATE_KEY: secret });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("RELAYER_PRIVATE_KEY");
      expect(message).not.toContain(secret);
    });

    it("rejects a fee recipient that is not an address", () => {
      expect(() =>
        loadConfig({ ...VALID_ENV, FEE_RECIPIENT_ADDRESS: "0x123" }),
      ).toThrow(/FEE_RECIPIENT_ADDRESS/);
    });

    it("rejects a deployments file for another chain", () => {
      expect(() => loadConfig({ ...VALID_ENV, CHAIN_ID: "84532" })).toThrow(
        /CHAIN_ID/,
      );
    });

    it("names an unreadable deployments file", () => {
      expect(() =>
        loadConfig({ ...VALID_ENV, DEPLOYMENTS_FILE: "/nonexistent/x.json" }),
      ).toThrow(/DEPLOYMENTS_FILE/);
    });
  });

  describe("reclaim", () => {
    const ATTESTOR = "0x244897572368eadf65bfbc5aec98d8e5443a9072";
    const OTHER_ATTESTOR = "0x5555555555555555555555555555555555555555";
    const ORIGIN = "https://lokartha-iota.vercel.app";
    const BANK_HASH = `0x${"ab".repeat(32)}`;
    const QRIS_HASH = `0x${"cd".repeat(32)}`;
    const ENABLED = {
      ...VALID_ENV,
      RECLAIM_ATTESTORS: `${ATTESTOR}, ${OTHER_ATTESTOR}`,
      RECLAIM_SOURCES_ORIGIN: ORIGIN,
      RECLAIM_PROVIDER_HASHES_BANK: BANK_HASH,
    };

    it("is off when none of the variables is set", () => {
      expect(loadConfig(VALID_ENV).reclaim).toBeNull();
    });

    it("is off when the variables are blank", () => {
      const config = loadConfig({
        ...VALID_ENV,
        RECLAIM_ATTESTORS: " ",
        RECLAIM_SOURCES_ORIGIN: "",
        RECLAIM_PROVIDER_HASHES_BANK: " ",
        RECLAIM_PROVIDER_HASHES_QRIS: "",
      });
      expect(config.reclaim).toBeNull();
    });

    it("builds the attestors and the bank provider", () => {
      expect(loadConfig(ENABLED).reclaim).toEqual({
        attestors: [ATTESTOR, OTHER_ATTESTOR],
        providers: {
          bank: {
            providerHashes: [BANK_HASH],
            url: `${ORIGIN}/bank/api/statement`,
          },
        },
      });
    });

    it("adds the qris provider and lists several hashes per kind", () => {
      const config = loadConfig({
        ...ENABLED,
        RECLAIM_PROVIDER_HASHES_BANK: `${BANK_HASH},${QRIS_HASH}`,
        RECLAIM_PROVIDER_HASHES_QRIS: QRIS_HASH,
      });
      expect(config.reclaim?.providers).toEqual({
        bank: {
          providerHashes: [BANK_HASH, QRIS_HASH],
          url: `${ORIGIN}/bank/api/statement`,
        },
        qris: {
          providerHashes: [QRIS_HASH],
          url: `${ORIGIN}/qris/api/settlements`,
        },
      });
    });

    it("accepts an origin with a trailing slash", () => {
      const config = loadConfig({
        ...ENABLED,
        RECLAIM_SOURCES_ORIGIN: `${ORIGIN}/`,
      });
      expect(config.reclaim?.providers.bank?.url).toBe(
        `${ORIGIN}/bank/api/statement`,
      );
    });

    it.each([
      ["attestors", "RECLAIM_ATTESTORS"],
      ["the origin", "RECLAIM_SOURCES_ORIGIN"],
      ["the bank hashes", "RECLAIM_PROVIDER_HASHES_BANK"],
    ])("fails closed when only %s is missing", (_label, name) => {
      const env: Record<string, string | undefined> = { ...ENABLED };
      delete env[name];
      expect(() => loadConfig(env)).toThrow(new RegExp(name));
    });

    it("enables Reclaim with the qris hashes alone", () => {
      const { RECLAIM_PROVIDER_HASHES_BANK: _bank, ...rest } = ENABLED;
      const config = loadConfig({
        ...rest,
        RECLAIM_PROVIDER_HASHES_QRIS: QRIS_HASH,
      });
      expect(Object.keys(config.reclaim?.providers ?? {})).toEqual(["qris"]);
    });

    it("fails closed when only the hashes are set", () => {
      expect(() =>
        loadConfig({ ...VALID_ENV, RECLAIM_PROVIDER_HASHES_QRIS: QRIS_HASH }),
      ).toThrow(/RECLAIM_ATTESTORS, RECLAIM_SOURCES_ORIGIN/);
    });

    it.each([
      ["an attestor that is not an address", { RECLAIM_ATTESTORS: "0x123" }],
      [
        "a list with one bad attestor",
        { RECLAIM_ATTESTORS: `${ATTESTOR},nope` },
      ],
      ["an origin with a path", { RECLAIM_SOURCES_ORIGIN: `${ORIGIN}/bank` }],
      ["an origin with a query", { RECLAIM_SOURCES_ORIGIN: `${ORIGIN}?a=1` }],
      [
        "an http origin",
        { RECLAIM_SOURCES_ORIGIN: "http://lokartha-iota.vercel.app" },
      ],
      ["an origin that is not a url", { RECLAIM_SOURCES_ORIGIN: "nope" }],
      ["a hash of the wrong length", { RECLAIM_PROVIDER_HASHES_BANK: "0xab" }],
      [
        "a hash that is not hex",
        { RECLAIM_PROVIDER_HASHES_BANK: `0x${"zz".repeat(32)}` },
      ],
    ])("rejects %s without echoing it", (_label, extra) => {
      const [name, value] = Object.entries(extra)[0] ?? [];
      let message = "";
      try {
        loadConfig({ ...ENABLED, ...extra });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain(String(name));
      expect(message).not.toContain(String(value));
    });
  });
});
