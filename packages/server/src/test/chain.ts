import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { z } from "zod";
import { type Deployments, readDeployments } from "../chain/deployments";

const run = promisify(execFile);

/** Env var holding the directory `globalSetup` fills with the deployed-state fixture. */
export const CHAIN_FIXTURE_ENV = "LOKARTHA_CHAIN_FIXTURE";
/** Set to `1` to skip starting the fixture chain (and the tests that need it). */
export const SKIP_CHAIN_ENV = "LOKARTHA_SKIP_CHAIN";

export const STATE_FILE = "state.json";
export const DEPLOYMENTS_FILE = "deployments.json";
export const KEYS_FILE = "keys.json";

const START_TIMEOUT_MS = 20_000;
const LISTENING = /Listening on ([\d.]+):(\d+)/;

export interface TestChainKeys {
  /** The deployer, which holds ADMIN on the factory: it stands for the Lokartha admin's own wallet. Test helper only. */
  admin: Hex;
  relayer: Hex;
  attestor: Hex;
  scorer: Hex;
  bridge: Hex;
  /** Funded accounts with no role on chain, for officer and manager wallets. */
  spare: Hex[];
}

export interface TestChain {
  rpcUrl: string;
  deployments: Deployments;
  keys: TestChainKeys;
  /** Process id of the anvil child. */
  pid: number | undefined;
  /** Stops anvil and waits for it to exit. */
  stop(): Promise<void>;
}

const HexKey = z.custom<Hex>(
  (value) => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value),
);
const KeysFile = z.object({
  admin: HexKey,
  relayer: HexKey,
  attestor: HexKey,
  scorer: HexKey,
  bridge: HexKey,
  spare: z.array(HexKey).min(3),
});

export interface Anvil {
  rpcUrl: string;
  pid: number | undefined;
  stop(): Promise<void>;
}

const KILL_AFTER_MS = 5_000;
const SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
 * Starts anvil on a port it picks itself (`--port 0`) and resolves with the
 * URL it reports once it is listening. `args` are extra anvil flags.
 * The child dies with this process: on exit, and on SIGTERM or SIGINT (the
 * signal is re-raised once anvil is gone, so the default behaviour holds).
 */
export async function startAnvil(args: string[] = []): Promise<Anvil> {
  const child = spawn("anvil", ["--port", "0", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const killOnExit = (): void => {
    child.kill("SIGKILL");
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    killOnExit();
    removeHandlers();
    process.kill(process.pid, signal);
  };
  const handlers = SIGNALS.map((signal) => {
    const handler = (): void => onSignal(signal);
    return [signal, handler] as const;
  });
  function removeHandlers(): void {
    process.off("exit", killOnExit);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  process.once("exit", killOnExit);
  for (const [signal, handler] of handlers) process.on(signal, handler);

  const stopped = new Promise<void>((resolve) => {
    child.once("close", () => {
      removeHandlers();
      resolve();
    });
  });
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const escalate = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
      await stopped;
      clearTimeout(escalate);
      return;
    }
    await stopped;
  };

  try {
    const rpcUrl = await listeningUrl(child);
    return { rpcUrl, pid: child.pid, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Lines that must never reach an error message: anvil's banner prints the dev keys and mnemonic. */
const SECRET_LINE = /0x[0-9a-fA-F]{64}|private key|mnemonic|test test test/i;

/** The last non-empty output line that holds no key material. */
function lastSafeLine(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !SECRET_LINE.test(line));
  return lines.at(-1) ?? "(no output)";
}

/** Waits for anvil's "Listening on host:port" line. Keeps draining stdout afterwards so anvil never blocks on a full pipe. */
function listeningUrl(child: ChildProcess): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let output = "";
    let found = false;
    const timer = setTimeout(
      () =>
        reject(
          new Error(`anvil did not start in time: ${lastSafeLine(output)}`),
        ),
      START_TIMEOUT_MS,
    );
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const hint =
        error.code === "ENOENT"
          ? ` (install Foundry, or set ${SKIP_CHAIN_ENV}=1)`
          : "";
      reject(new Error(`cannot run anvil${hint}: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!found) {
        reject(
          new Error(`anvil exited with code ${code}: ${lastSafeLine(output)}`),
        );
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!found) output += chunk.toString();
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (found) return;
      output += chunk.toString();
      const match = LISTENING.exec(output);
      if (!match) return;
      found = true;
      clearTimeout(timer);
      resolve(`http://${match[1]}:${match[2]}`);
    });
  });
}

/** Absolute path of the repository root. */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");

/**
 * Runs `. contracts/scripts/anvil-env.sh` and returns the variables it exports, so the
 * test chain and `contracts:deploy:local` share one key derivation.
 */
export async function anvilEnv(): Promise<Record<string, string>> {
  const names = [
    "ANVIL_MNEMONIC",
    "DEPLOYER_PRIVATE_KEY",
    "RELAYER_PRIVATE_KEY",
    "ATTESTOR_PRIVATE_KEY",
    "SCORER_PRIVATE_KEY",
    "BRIDGE_PRIVATE_KEY",
  ];
  const script = `. contracts/scripts/anvil-env.sh && printf '%s\\n' ${names.map((n) => `"$${n}"`).join(" ")}`;
  const { stdout } = await run("bash", ["-c", script], { cwd: REPO_ROOT });
  const values = stdout.trimEnd().split("\n");
  return Object.fromEntries(names.map((name, i) => [name, values[i] ?? ""]));
}

/**
 * Starts a private anvil chain from the state `globalSetup` saved after
 * deploying the real contracts, so each test file gets its own chain and
 * nonces. Call `stop()` when done.
 */
export async function testChain(): Promise<TestChain> {
  const fixture = process.env[CHAIN_FIXTURE_ENV];
  if (!fixture) {
    throw new Error(
      `${CHAIN_FIXTURE_ENV} is not set: the chain fixture comes from the vitest globalSetup (it is skipped when ${SKIP_CHAIN_ENV}=1)`,
    );
  }
  const keys = KeysFile.parse(
    JSON.parse(readFileSync(join(fixture, KEYS_FILE), "utf8")),
  );
  const deployments = readDeployments(join(fixture, DEPLOYMENTS_FILE));
  const anvil = await startAnvil(["--load-state", join(fixture, STATE_FILE)]);
  return {
    rpcUrl: anvil.rpcUrl,
    deployments,
    keys,
    pid: anvil.pid,
    stop: anvil.stop,
  };
}
