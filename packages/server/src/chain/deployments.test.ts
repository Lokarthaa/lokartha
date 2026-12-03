import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { parseDeployments, readDeployments } from "./deployments";

const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

/** The JSON shape `contracts/script/Deploy.s.sol` writes. */
const FORGE_JSON = {
  chainId: 31337,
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
  directLoanBook: addr(12),
  lokarthaCreditSft: addr(13),
  invoiceBook: addr(14),
  feeRecipient: addr(15),
};

describe("parseDeployments", () => {
  it("maps the forge file to named addresses", () => {
    const parsed = parseDeployments(FORGE_JSON);
    expect(parsed.chainId).toBe(31337);
    expect(parsed.mockIdrx).toBe(addr(1));
    expect(parsed.directLoanBook).toBe(getAddress(addr(12)));
    expect(parsed.creditSft).toBe(getAddress(addr(13)));
    expect(parsed.invoiceBook).toBe(getAddress(addr(14)));
    expect(parsed.feeRecipient).toBe(getAddress(addr(15)));
    expect(parsed.attestationRegistry).toBe(addr(2));
    expect(parsed.factory).toBe(addr(5));
  });

  it("normalises addresses to their checksum form", () => {
    const lower = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
    const parsed = parseDeployments({ ...FORGE_JSON, mockIdrx: lower });
    expect(parsed.mockIdrx).toBe("0x5FbDB2315678afecb367f032d93F642f64180aa3");
  });

  it("ignores keys it does not know", () => {
    expect(() =>
      parseDeployments({ ...FORGE_JSON, somethingNew: "x" }),
    ).not.toThrow();
  });

  it("rejects a file without the factory", () => {
    const { koperasiPoolFactory: _factory, ...rest } = FORGE_JSON;
    expect(() => parseDeployments(rest)).toThrow(/koperasiPoolFactory/);
  });

  it("rejects an address that is not an EVM address", () => {
    expect(() =>
      parseDeployments({ ...FORGE_JSON, mockIdrx: "0x1234" }),
    ).toThrow(/mockIdrx/);
  });
});

describe("readDeployments", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads and parses a deployments file", () => {
    dir = mkdtempSync(join(tmpdir(), "deployments-"));
    const file = join(dir, "31337.json");
    writeFileSync(file, JSON.stringify(FORGE_JSON));
    expect(readDeployments(file).factory).toBe(addr(5));
  });

  it("names the file when it cannot be read", () => {
    expect(() => readDeployments("/nonexistent/31337.json")).toThrow(
      /31337\.json/,
    );
  });
});
