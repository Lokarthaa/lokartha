import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { mnemonicToAccount } from "viem/accounts";
import {
  anvilEnv,
  CHAIN_FIXTURE_ENV,
  DEPLOYMENTS_FILE,
  KEYS_FILE,
  REPO_ROOT,
  SKIP_CHAIN_ENV,
  STATE_FILE,
  startAnvil,
} from "../src/test/chain";

const run = promisify(execFile);

/** Mnemonic indexes of the funded accounts that hold no role (0-4 and 10 are role accounts). */
const SPARE_INDEXES = [5, 6, 7, 8, 9];
const CHAIN_ID = 31337;
const FORGE_TIMEOUT_MS = 180_000;
/** Exit status bash gives when `forge` is not on PATH. */
const COMMAND_NOT_FOUND = 127;
const DEPLOYMENTS_PATH = join(
  REPO_ROOT,
  "contracts",
  "deployments",
  `${CHAIN_ID}.json`,
);

/**
 * Deploys the real contracts to a throwaway anvil chain and saves the result
 * (anvil state, the deployments file, the role keys) in a temp directory that
 * test files reach through `LOKARTHA_CHAIN_FIXTURE`. `testChain()` replays it.
 * Set `LOKARTHA_SKIP_CHAIN=1` to skip all of this.
 */
export default async function setup(): Promise<() => Promise<void>> {
  if (process.env[SKIP_CHAIN_ENV] === "1") return async () => {};

  const dir = mkdtempSync(join(tmpdir(), "lokartha-chain-"));
  const anvil = await startAnvil(["--chain-id", String(CHAIN_ID)]);
  const teardown = async (): Promise<void> => {
    await anvil.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    writeFileSync(
      join(dir, DEPLOYMENTS_FILE),
      await deployContracts(anvil.rpcUrl),
    );
    writeFileSync(join(dir, STATE_FILE), await dumpState(anvil.rpcUrl));
    writeFileSync(join(dir, KEYS_FILE), JSON.stringify(await roleKeys()));
  } catch (error) {
    await teardown();
    throw error;
  }
  process.env[CHAIN_FIXTURE_ENV] = dir;
  return teardown;
}

/**
 * Runs the deploy script with the shared anvil keys and returns the
 * deployments JSON. The script writes `contracts/deployments/31337.json`,
 * which a developer's local chain may rely on, so that file is put back.
 */
async function deployContracts(rpcUrl: string): Promise<string> {
  const previous = existsSync(DEPLOYMENTS_PATH)
    ? readFileSync(DEPLOYMENTS_PATH)
    : undefined;
  try {
    await run(
      "bash",
      [
        "-c",
        '. contracts/scripts/anvil-env.sh && cd contracts && forge script script/Deploy.s.sol --rpc-url "$1" --broadcast',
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

/** The anvil state as JSON, the format `--load-state` reads. `anvil_dumpState` returns it gzipped and hex-encoded. */
async function dumpState(rpcUrl: string): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_dumpState",
      params: [],
    }),
  });
  const body: { result?: string; error?: { message: string } } =
    await response.json();
  if (typeof body.result !== "string") {
    throw new Error(
      `anvil_dumpState failed: ${body.error?.message ?? "no result"}`,
    );
  }
  return gunzipSync(Buffer.from(body.result.slice(2), "hex")).toString("utf8");
}

interface FixtureKeys {
  admin: string;
  relayer: string;
  attestor: string;
  scorer: string;
  bridge: string;
  spare: string[];
}

async function roleKeys(): Promise<FixtureKeys> {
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
