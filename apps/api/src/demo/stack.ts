import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { parseDeployments } from "../chain/deployments";
import { deployContracts, LOCAL_CHAIN_ID, roleKeys } from "../devkit/deploy";
import {
  createLoanFlow,
  type LoanFlow,
  type SignerKeys,
} from "../devkit/loan-flow";
import { KeysFile, startAnvil, type TestChain } from "../test/chain";
import { pgliteTestDb } from "../test/db";
import {
  type Cast,
  createNarrator,
  flowStepText,
  MAS_JOSJIS,
  type Narrator,
} from "./narrate";

const exec = promisify(execFile);

/** What the demo runs on: its own chain, database and app. */
export interface DemoStack {
  chain: TestChain;
  /** The in-process app (`flow.t`) and the steps of a loan on it. */
  flow: LoanFlow;
  /** Keys of the koperasi's officer, manager and supervisor: anvil's public dev accounts 5, 6 and 7. */
  signers: SignerKeys;
  narrator: Narrator;
  /** The borrower the loan flow's lines are about; a scenario sets its own. */
  cast: Cast;
  /** Stops the chain and closes the database. */
  stop(): Promise<void>;
}

export interface DemoStackOptions {
  /** No narration: for tests. */
  quiet?: boolean;
  /** Where the narration goes, one line at a time; the console by default. */
  write?: (text: string) => void;
}

const FOUNDRY_TOOLS = ["forge", "anvil", "cast"];
const FOUNDRY_HINT =
  "Pasang Foundry dulu: curl -L https://foundry.paradigm.xyz | bash, lalu jalankan foundryup, dan buka terminal baru supaya forge, anvil, dan cast ada di PATH.";

/** Fails with a way forward when Foundry is not installed. */
async function requireFoundry(): Promise<void> {
  for (const tool of FOUNDRY_TOOLS) {
    try {
      await exec(tool, ["--version"]);
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      throw new Error(
        missing
          ? `Perintah "${tool}" tidak ditemukan. ${FOUNDRY_HINT}`
          : `Perintah "${tool}" gagal dijalankan: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function chainIdOf(rpcUrl: string): Promise<number> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    }),
  });
  const body: { result?: string } = await response.json();
  return Number.parseInt(body.result ?? "", 16);
}

/**
 * Starts the demo's own world: an anvil chain with the contracts deployed, an
 * in-memory PGlite database with every migration, and the app in this process
 * with a fresh verification key, the simulated clock on and no relayer worker
 * (the scenarios drain the relayer themselves, step by step). Refuses to run
 * on anything but the local chain. Call `stop()` when done.
 */
export async function startDemoStack(
  options: DemoStackOptions = {},
): Promise<DemoStack> {
  const narrator = createNarrator({
    quiet: options.quiet ?? false,
    ...(options.write ? { write: options.write } : {}),
  });
  narrator.note(
    "Menyiapkan jaringan lokal dan kontrak (sekitar sepuluh detik)",
  );
  await requireFoundry();

  const anvil = await startAnvil(["--chain-id", String(LOCAL_CHAIN_ID)]);
  const database = await pgliteTestDb().catch(async (error: unknown) => {
    await anvil.stop();
    throw error;
  });
  const stop = async (): Promise<void> => {
    await Promise.allSettled([anvil.stop(), database.close()]);
  };
  try {
    // Before anything is deployed or signed: the demo runs on the local chain only.
    const live = await chainIdOf(anvil.rpcUrl);
    if (live !== LOCAL_CHAIN_ID) {
      throw new Error(
        `Demo hanya boleh berjalan di jaringan lokal (chainId ${LOCAL_CHAIN_ID}), bukan ${live}.`,
      );
    }
    const deployments = parseDeployments(
      JSON.parse(await deployContracts(anvil.rpcUrl)),
    );
    if (deployments.chainId !== LOCAL_CHAIN_ID) {
      throw new Error(
        `Kontrak ter-deploy di chainId ${deployments.chainId}, bukan jaringan lokal.`,
      );
    }
    const keys = KeysFile.parse(await roleKeys());
    const [officer, manager, supervisor] = keys.spare as [Hex, Hex, Hex];
    const chain: TestChain = {
      rpcUrl: anvil.rpcUrl,
      deployments,
      keys,
      pid: anvil.pid,
      stop: anvil.stop,
    };
    // The flow's lines name whoever the running scenario is about.
    let built: DemoStack | undefined;
    const flow = await createLoanFlow(
      chain,
      { allowSimClock: true },
      {
        database,
        onStep: (step) =>
          narrator.step(flowStepText(step, built?.cast ?? MAS_JOSJIS)),
      },
    );
    built = {
      chain,
      flow,
      signers: { officer, manager, supervisor },
      narrator,
      cast: MAS_JOSJIS,
      stop,
    };
    return built;
  } catch (error) {
    await stop();
    throw error;
  }
}
