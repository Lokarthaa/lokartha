import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  deployContracts,
  LOCAL_CHAIN_ID,
  roleKeys,
} from "../src/devkit/deploy";
import {
  CHAIN_FIXTURE_ENV,
  DEPLOYMENTS_FILE,
  KEYS_FILE,
  SKIP_CHAIN_ENV,
  STATE_FILE,
  startAnvil,
} from "../src/test/chain";

/**
 * Deploys the real contracts to a throwaway anvil chain and saves the result
 * (anvil state, the deployments file, the role keys) in a temp directory that
 * test files reach through `LOKARTHA_CHAIN_FIXTURE`. `testChain()` replays it.
 * Set `LOKARTHA_SKIP_CHAIN=1` to skip all of this.
 */
export default async function setup(): Promise<() => Promise<void>> {
  if (process.env[SKIP_CHAIN_ENV] === "1") return async () => {};

  const dir = mkdtempSync(join(tmpdir(), "lokartha-chain-"));
  const anvil = await startAnvil(["--chain-id", String(LOCAL_CHAIN_ID)]);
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
