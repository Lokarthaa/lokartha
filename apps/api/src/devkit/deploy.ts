import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { mnemonicToAccount } from "viem/accounts";
import { anvilEnv, REPO_ROOT, SKIP_CHAIN_ENV } from "../test/chain";

const run = promisify(execFile);

/** Mnemonic indexes of the funded accounts that hold no role (0-4 and 10 are role accounts). */
export const SPARE_INDEXES = [5, 6, 7, 8, 9];
export const LOCAL_CHAIN_ID = 31337;
const FORGE_TIMEOUT_MS = 180_000;
/** Exit status bash gives when `forge` is not on PATH. */
const COMMAND_NOT_FOUND = 127;
const DEPLOYMENTS_PATH = join(
  REPO_ROOT,
  "contracts",
  "deployments",
  `${LOCAL_CHAIN_ID}.json`,
);

/**
 * Runs the deploy script with the shared anvil keys and returns the
 * deployments JSON. The script writes `contracts/deployments/31337.json`,
 * which a developer's local chain may rely on, so that file is put back.
 */
export async function deployContracts(rpcUrl: string): Promise<string> {
  const previous = existsSync(DEPLOYMENTS_PATH)
    ? readFileSync(DEPLOYMENTS_PATH)
    : undefined;
  try {
    await run(
      "bash",
      [
        "-c",
        '. scripts/anvil-env.sh && cd contracts && forge script script/Deploy.s.sol --rpc-url "$1" --broadcast',
        "bash",
        rpcUrl,
      ],
      {
        cwd: REPO_ROOT,
        maxBuffer: 64 * 1024 * 1024,
        timeout: FORGE_TIMEOUT_MS,
      },
    );
    return readFileSync(DEPLOYMENTS_PATH, "utf8");
  } catch (error) {
    throw new Error(forgeFailure(error));
  } finally {
    if (previous) writeFileSync(DEPLOYMENTS_PATH, previous);
    else rmSync(DEPLOYMENTS_PATH, { force: true });
  }
}

function forgeFailure(error: unknown): string {
  const failure = error as {
    code?: number | string;
    killed?: boolean;
    stderr?: string;
  };
  const notFound =
    failure.code === COMMAND_NOT_FOUND || failure.code === "ENOENT";
  const hint = notFound ? ` (install Foundry, or set ${SKIP_CHAIN_ENV}=1)` : "";
  const reason = failure.killed
    ? `timed out after ${FORGE_TIMEOUT_MS} ms`
    : (failure.stderr ?? "").trim().split("\n").slice(-10).join("\n");
  return `forge script failed${hint}: ${reason}`;
}

export interface FixtureKeys {
  admin: string;
  relayer: string;
  attestor: string;
  scorer: string;
  bridge: string;
  spare: string[];
}

/** The role keys and the funded role-less keys of anvil's public mnemonic. */
export async function roleKeys(): Promise<FixtureKeys> {
  const env = await anvilEnv();
  const mnemonic = env.ANVIL_MNEMONIC ?? "";
  const spare = SPARE_INDEXES.map((addressIndex) => {
    const key = mnemonicToAccount(mnemonic, { addressIndex }).getHdKey()
      .privateKey;
    if (!key) {
      throw new Error(`no private key for mnemonic index ${addressIndex}`);
    }
    return `0x${Buffer.from(key).toString("hex")}`;
  });
  return {
    admin: env.DEPLOYER_PRIVATE_KEY ?? "",
    relayer: env.RELAYER_PRIVATE_KEY ?? "",
    attestor: env.ATTESTOR_PRIVATE_KEY ?? "",
    scorer: env.SCORER_PRIVATE_KEY ?? "",
    bridge: env.BRIDGE_PRIVATE_KEY ?? "",
    spare,
  };
}
