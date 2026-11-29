// Compares what the local indexer serves with what the local chain holds.
// Run it against anvil after `bun run indexer:dev:local` has caught up.
// Exits 1 on any difference.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, getAddress, http } from "viem";
import {
  koperasiPoolAbi,
  mockIdrxAbi,
  poolGovernanceAbi,
} from "../../../packages/shared/src/abi/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const deployment = JSON.parse(
  readFileSync(
    resolve(here, "../../../contracts/deployments/31337.json"),
    "utf8",
  ),
) as { mockIdrx: `0x${string}` };

const graphqlUrl =
  process.env.INDEXER_GRAPHQL_URL ?? "http://127.0.0.1:8080/v1/graphql";
const rpcUrl = process.env.CHAIN_RPC_URL ?? "http://127.0.0.1:8545";
const client = createPublicClient({ transport: http(rpcUrl) });

// Contract LoanStatus order; index 0 (None) never reaches the indexer.
const STATUS = [
  "none",
  "submitted",
  "in_review",
  "approved",
  "rejected",
  "cancelled",
  "active",
  "restructured",
  "repaid",
  "defaulted",
  "written_off",
];

const QUERY = `{
  Pool { id address governance cash pendingWithdrawals paused outstandingPrincipal offRamp maxLoanBps }
  Loan { id poolAddress loanId status principal totalDue totalPaid principalRepaid writtenDown }
  Signer { governance account role active }
}`;

type PoolRow = {
  address: `0x${string}`;
  governance: `0x${string}`;
  cash: string;
  pendingWithdrawals: string;
  paused: boolean;
  outstandingPrincipal: string;
  offRamp: string | null;
  maxLoanBps: number | null;
};
type LoanRow = {
  poolAddress: `0x${string}`;
  loanId: `0x${string}`;
  status: string;
  principal: string;
  totalDue: string;
  totalPaid: string;
  principalRepaid: string;
  writtenDown: string;
};
type SignerRow = {
  governance: `0x${string}`;
  account: `0x${string}`;
  role: number;
  active: boolean;
};

const res = await fetch(graphqlUrl, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: QUERY }),
});
const body = (await res.json()) as {
  data?: { Pool: PoolRow[]; Loan: LoanRow[]; Signer: SignerRow[] };
  errors?: unknown;
};
if (!body.data)
  throw new Error(`indexer query failed: ${JSON.stringify(body)}`);
const { Pool: pools, Loan: loans, Signer: signers } = body.data;

let failures = 0;
function check(label: string, indexed: unknown, chain: unknown) {
  const same = String(indexed).toLowerCase() === String(chain).toLowerCase();
  if (!same) failures += 1;
  console.log(
    `${same ? "ok  " : "FAIL"} ${label}: indexer=${indexed} chain=${chain}`,
  );
}

for (const p of pools) {
  const pool = getAddress(p.address);
  const gov = getAddress(p.governance);
  const read = <T>(fn: string): Promise<T> =>
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: fn,
    } as never) as Promise<T>;
  const tag = `pool ${p.address.slice(0, 10)}`;
  const balance = await client.readContract({
    address: deployment.mockIdrx,
    abi: mockIdrxAbi,
    functionName: "balanceOf",
    args: [pool],
  });
  check(`${tag} cash`, p.cash, balance);
  check(
    `${tag} outstandingPrincipal`,
    p.outstandingPrincipal,
    await read<bigint>("outstandingPrincipal"),
  );
  check(
    `${tag} pendingWithdrawals`,
    p.pendingWithdrawals,
    await read<bigint>("pendingWithdrawals"),
  );
  check(`${tag} paused`, p.paused, await read<boolean>("paused"));
  check(
    `${tag} offRamp`,
    p.offRamp,
    await client.readContract({
      address: gov,
      abi: poolGovernanceAbi,
      functionName: "offRamp",
    }),
  );
  const params = await client.readContract({
    address: gov,
    abi: poolGovernanceAbi,
    functionName: "getParams",
  });
  check(`${tag} maxLoanBps`, p.maxLoanBps, params.maxLoanBps);
}

for (const l of loans) {
  const chain = await client.readContract({
    address: getAddress(l.poolAddress),
    abi: koperasiPoolAbi,
    functionName: "getLoan",
    args: [l.loanId],
  });
  const tag = `loan ${l.loanId.slice(0, 10)}`;
  check(`${tag} status`, l.status, STATUS[chain.status]);
  check(`${tag} principal`, l.principal, chain.principal);
  check(`${tag} totalDue`, l.totalDue, chain.totalDue);
  check(`${tag} totalPaid`, l.totalPaid, chain.paid);
  check(`${tag} principalRepaid`, l.principalRepaid, chain.principalRepaid);
  check(`${tag} writtenDown`, l.writtenDown, chain.writtenDown);
}

for (const s of signers) {
  const role = await client.readContract({
    address: getAddress(s.governance),
    abi: poolGovernanceAbi,
    functionName: "roleOf",
    args: [getAddress(s.account)],
  });
  check(`signer ${s.account.slice(0, 10)} role`, s.active ? s.role : 0, role);
}

console.log(
  `${pools.length} pool(s), ${loans.length} loan(s), ${signers.length} signer(s) compared`,
);
if (failures > 0) {
  console.error(`${failures} difference(s)`);
  process.exit(1);
}
