import { readFileSync } from "node:fs";
import { type Address, getAddress, isAddress } from "viem";
import { z } from "zod";

/** An EVM address, normalised to its EIP-55 checksum form so comparisons never depend on the file's casing. */
const EvmAddress = z
  .string()
  .refine((value): value is Address => isAddress(value), {
    message: "must be a valid EVM address",
  })
  .transform((value) => getAddress(value));

/**
 * The file `contracts/script/Deploy.s.sol` writes to `deployments/<chainId>.json`.
 * Not strict on purpose: unknown keys are ignored, so a newer deploy script can
 * add fields without breaking an older API.
 */
const ForgeDeployments = z
  .object({
    chainId: z.number().int().positive(),
    mockIdrx: EvmAddress,
    attestationRegistry: EvmAddress,
    koperasiPoolImplementation: EvmAddress,
    poolGovernanceImplementation: EvmAddress,
    koperasiPoolFactory: EvmAddress,
    directLoanBook: EvmAddress,
    lokarthaCreditSft: EvmAddress,
    invoiceBook: EvmAddress,
    feeRecipient: EvmAddress,
    deployer: EvmAddress,
    relayer: EvmAddress,
    attestor: EvmAddress,
    scorer: EvmAddress,
    bridge: EvmAddress,
    roleAdmin: EvmAddress,
  })
  .transform((file) => ({
    chainId: file.chainId,
    mockIdrx: file.mockIdrx,
    attestationRegistry: file.attestationRegistry,
    factory: file.koperasiPoolFactory,
    directLoanBook: file.directLoanBook,
    creditSft: file.lokarthaCreditSft,
    invoiceBook: file.invoiceBook,
    feeRecipient: file.feeRecipient,
    poolImplementation: file.koperasiPoolImplementation,
    governanceImplementation: file.poolGovernanceImplementation,
    roles: {
      deployer: file.deployer,
      relayer: file.relayer,
      attestor: file.attestor,
      scorer: file.scorer,
      bridge: file.bridge,
      roleAdmin: file.roleAdmin,
    },
  }));

export type Deployments = z.output<typeof ForgeDeployments>;

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
}

/** Validates the parsed JSON of a forge deployments file. Throws one error naming every bad field. */
export function parseDeployments(json: unknown): Deployments {
  const parsed = ForgeDeployments.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Invalid deployments: ${describeIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** Reads and validates a deployments file. */
export function readDeployments(path: string): Deployments {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read deployments file ${path}: ${reason}`);
  }
  try {
    return parseDeployments(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: ${reason}`);
  }
}
