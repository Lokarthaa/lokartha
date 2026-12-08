// Writes config.yaml and abis/*.json from the exported contract ABIs and
// contracts/deployments/<chainId>.json, so no address is copied by hand.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  attestationRegistryAbi,
  directLoanBookAbi,
  invoiceBookAbi,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  mockIdrxAbi,
  poolGovernanceAbi,
} from "../../../packages/shared/src/abi/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, "..");
const deploymentsDir = resolve(appDir, "../../contracts/deployments");

type AbiItem = { type: string; name?: string };
type Deployment = {
  chainId: number;
  startBlock?: number;
  koperasiPoolFactory: string;
  mockIdrx: string;
  attestationRegistry: string;
  /** Level 1 books; a chain deployed before them has none. */
  directLoanBook?: string;
  invoiceBook?: string;
};

const ZERO = "0x0000000000000000000000000000000000000000";
const PLACEHOLDER: Deployment = {
  chainId: 31337,
  koperasiPoolFactory: ZERO,
  mockIdrx: ZERO,
  attestationRegistry: ZERO,
};

const CONTRACTS = [
  { name: "KoperasiPoolFactory", abi: koperasiPoolFactoryAbi },
  { name: "KoperasiPool", abi: koperasiPoolAbi },
  { name: "PoolGovernance", abi: poolGovernanceAbi },
  { name: "MockIDRX", abi: mockIdrxAbi },
  { name: "AttestationRegistry", abi: attestationRegistryAbi },
  { name: "DirectLoanBook", abi: directLoanBookAbi },
  { name: "InvoiceBook", abi: invoiceBookAbi },
] as const;

const NETWORKS = [
  {
    id: 31337,
    // anvil has no HyperSync, so it syncs over RPC.
    transport: [
      "    rpc:",
      "      - url: http://127.0.0.1:8545",
      "        for: sync",
    ],
  },
  // HyperSync is used by default; the token comes from ENVIO_API_TOKEN.
  { id: 84532, transport: [] as string[] },
] as const;

// Library events (OpenZeppelin access control, EIP-712, initializers, ERC-20
// allowances) carry no domain data, so they are not indexed and need no handler.
const UNINDEXED_EVENTS = new Set([
  "Approval",
  "EIP712DomainChanged",
  "Initialized",
  "RoleAdminChanged",
  "RoleGranted",
  "RoleRevoked",
]);

function eventNames(abi: readonly AbiItem[]): string[] {
  return abi
    .filter((i) => i.type === "event")
    .map((i) => i.name as string)
    .filter((name) => !UNINDEXED_EVENTS.has(name));
}

// A deployment file is the only source of real addresses. A chain without one
// gets zero-address placeholders, which is only for codegen and the tests: a
// run never indexes them (see `selectChains`).
function readDeployment(chainId: number): Deployment | undefined {
  const file = resolve(deploymentsDir, `${chainId}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as Deployment;
}

// INDEXER_CHAINS (comma-separated chain ids) names the chains explicitly. A
// named chain needs its deployment file, so a typo or a missing deploy fails
// loudly instead of indexing the zero address; INDEXER_PLACEHOLDERS=1 allows
// placeholders instead (the tests need both chains). Without INDEXER_CHAINS,
// only chains that have a deployment file are indexed; when there is none
// (CI), 31337 with placeholders keeps codegen working.
function selectChains(): { id: number; deployment: Deployment }[] {
  const explicit = process.env.INDEXER_CHAINS?.split(",").map((c) =>
    Number(c.trim()),
  );
  if (explicit) {
    const unknown = explicit.filter((id) => !NETWORKS.some((n) => n.id === id));
    if (unknown.length > 0) {
      throw new Error(`INDEXER_CHAINS has unsupported chains: ${unknown}`);
    }
    const placeholders = process.env.INDEXER_PLACEHOLDERS === "1";
    return explicit.map((id) => {
      const deployment = readDeployment(id);
      if (deployment) return { id, deployment };
      if (!placeholders) {
        throw new Error(
          `INDEXER_CHAINS names chain ${id} but contracts/deployments/${id}.json does not exist; deploy first or set INDEXER_PLACEHOLDERS=1`,
        );
      }
      return { id, deployment: { ...PLACEHOLDER, chainId: id } };
    });
  }
  const deployed = NETWORKS.flatMap(({ id }) => {
    const deployment = readDeployment(id);
    return deployment ? [{ id, deployment }] : [];
  });
  return deployed.length > 0
    ? deployed
    : [{ id: 31337, deployment: PLACEHOLDER }];
}

// INDEXER_START_BLOCK_<chainId> overrides the deployment file's startBlock;
// without either, indexing starts at block 0.
function startBlock(id: number, d: Deployment): number {
  const raw = process.env[`INDEXER_START_BLOCK_${id}`];
  if (raw === undefined || raw === "") return d.startBlock ?? 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`INDEXER_START_BLOCK_${id} must be a block number: ${raw}`);
  }
  return value;
}

function chainBlock(
  id: number,
  transport: readonly string[],
  d: Deployment,
): string[] {
  return [
    `  - id: ${id}`,
    `    start_block: ${startBlock(id, d)}`,
    ...transport,
    "    contracts:",
    "      - name: KoperasiPoolFactory",
    `        address: "${d.koperasiPoolFactory}"`,
    "      - name: KoperasiPool",
    "      - name: PoolGovernance",
    "      - name: MockIDRX",
    `        address: "${d.mockIdrx}"`,
    "      - name: AttestationRegistry",
    `        address: "${d.attestationRegistry}"`,
    // A chain deployed before the books watches the zero address, which
    // never logs, so codegen and the tests still have the contracts.
    "      - name: DirectLoanBook",
    `        address: "${d.directLoanBook ?? ZERO}"`,
    "      - name: InvoiceBook",
    `        address: "${d.invoiceBook ?? ZERO}"`,
  ];
}

mkdirSync(resolve(appDir, "abis"), { recursive: true });

const contractLines = CONTRACTS.flatMap(({ name, abi }) => {
  writeFileSync(
    resolve(appDir, `abis/${name}.json`),
    `${JSON.stringify(abi, null, 2)}\n`,
  );
  return [
    `  - name: ${name}`,
    `    abi_file_path: abis/${name}.json`,
    "    events:",
    ...eventNames(abi as readonly AbiItem[]).map((e) => `      - event: ${e}`),
  ];
});

const chainLines = (chains: { id: number; deployment: Deployment }[]) =>
  chains.flatMap(({ id, deployment }) => {
    const network = NETWORKS.find((n) => n.id === id);
    return chainBlock(id, network?.transport ?? [], deployment);
  });

const yaml = (chains: { id: number; deployment: Deployment }[]) =>
  [
    "# generated by scripts/generate-config.ts - do not edit",
    "# yaml-language-server: $schema=./node_modules/envio/evm.schema.json",
    "name: lokartha-indexer",
    "description: Lokartha koperasi pools and level 1 loan books",
    "contracts:",
    ...contractLines,
    "chains:",
    ...chainLines(chains),
    "",
  ].join("\n");

writeFileSync(resolve(appDir, "config.yaml"), yaml(selectChains()));

// Envio's hosted service cannot reach a local anvil, so it gets its own file
// with Base Sepolia alone (set "Config file" to this name in the dashboard).
const baseSepolia = readDeployment(84532);
if (baseSepolia) {
  writeFileSync(
    resolve(appDir, "config.base-sepolia.yaml"),
    yaml([{ id: 84532, deployment: baseSepolia }]),
  );
}
