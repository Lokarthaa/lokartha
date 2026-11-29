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

const CHAIN_ID = 31337;
const CHANGE_KIND = [
  "add_signer",
  "remove_signer",
  "set_params",
  "set_withdrawal_account",
  "set_off_ramp",
];
const WITHDRAWAL_STATE = ["none", "requested", "executed", "cancelled"];
const where = `(where: { chainId: { _eq: ${CHAIN_ID} } })`;
const QUERY = `{
  ChainState(where: { id: { _eq: "${CHAIN_ID}" } }) { globalPaused }
  Pool${where} { id address governance cash idleCash pendingWithdrawals paused activeLoans outstandingPrincipal offRamp maxLoanBps }
  Loan${where} { id poolAddress loanId status principal totalDue totalPaid principalRepaid writtenDown }
  Signer${where} { governance account role active }
  Withdrawal${where} { poolAddress: pool_id requestId status amount accountRef executableAt }
  PendingChange${where} { governance changeId kind status payload executableAt epoch }
}`;

type PoolRow = {
  id: string;
  address: `0x${string}`;
  governance: `0x${string}`;
  cash: string;
  idleCash: string;
  pendingWithdrawals: string;
  paused: boolean;
  activeLoans: number;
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
type WithdrawalRow = {
  poolAddress: string; // the pool id, `${chainId}-${address}`
  requestId: `0x${string}`;
  status: string;
  amount: string;
  accountRef: string;
  executableAt: string;
};
type ChangeRow = {
  governance: `0x${string}`;
  changeId: `0x${string}`;
  kind: string;
  status: string;
  payload: string;
  executableAt: string;
};

const res = await fetch(graphqlUrl, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: QUERY }),
});
const body = (await res.json()) as {
  data?: {
    ChainState: { globalPaused: boolean }[];
    Pool: PoolRow[];
    Loan: LoanRow[];
    Signer: SignerRow[];
    Withdrawal: WithdrawalRow[];
    PendingChange: ChangeRow[];
  };
  errors?: unknown;
};
if (!body.data)
  throw new Error(`indexer query failed: ${JSON.stringify(body)}`);
const {
  ChainState: chainStates,
  Pool: pools,
  Loan: loans,
  Signer: signers,
  Withdrawal: withdrawals,
  PendingChange: changes,
} = body.data;
const globalPaused = chainStates[0]?.globalPaused ?? false;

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
  check(
    `${tag} paused`,
    p.paused || globalPaused,
    await read<boolean>("paused"),
  );
  check(`${tag} idleCash`, p.idleCash, await read<bigint>("idleCash"));
  check(
    `${tag} activeLoans`,
    p.activeLoans,
    loans.filter(
      (l) =>
        l.poolAddress.toLowerCase() === p.address.toLowerCase() &&
        (l.status === "active" || l.status === "restructured"),
    ).length,
  );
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

// A signer account can hold several rows (one per role); the role the chain
// reports is the role of the active row, or none.
const roleByAccount = new Map<
  string,
  { governance: `0x${string}`; account: `0x${string}`; role: number }
>();
for (const s of signers) {
  const key = `${s.governance}-${s.account}`.toLowerCase();
  const seen = roleByAccount.get(key);
  if (s.active) roleByAccount.set(key, { ...s });
  else if (!seen) roleByAccount.set(key, { ...s, role: 0 });
}
for (const s of roleByAccount.values()) {
  const role = await client.readContract({
    address: getAddress(s.governance),
    abi: poolGovernanceAbi,
    functionName: "roleOf",
    args: [getAddress(s.account)],
  });
  check(`signer ${s.account.slice(0, 10)} role`, s.role, role);
}

for (const w of withdrawals) {
  const pool = w.poolAddress.slice(w.poolAddress.indexOf("-") + 1);
  const [amount, accountRef, executableAt, state] = await client.readContract({
    address: getAddress(pool),
    abi: koperasiPoolAbi,
    functionName: "getWithdrawal",
    args: [w.requestId],
  });
  const tag = `withdrawal ${w.requestId.slice(0, 10)}`;
  check(`${tag} status`, w.status, WITHDRAWAL_STATE[state]);
  check(`${tag} amount`, w.amount, amount);
  check(`${tag} accountRef`, w.accountRef, accountRef);
  check(`${tag} executableAt`, w.executableAt, executableAt);
}

// A change or recovery is queued on-chain while its executableAt is set.
// Proposed and stale changes are still queued (a stale one is only blocked
// from executing); executed and cancelled ones are deleted.
for (const c of changes) {
  const gov = getAddress(c.governance);
  const tag = `change ${c.changeId.slice(0, 10)}`;
  const queued = c.status === "proposed" || c.status === "stale";
  if (c.kind === "recovery") {
    const [recoveryId, executableAt] = await client.readContract({
      address: gov,
      abi: poolGovernanceAbi,
      functionName: "pendingRecovery",
    });
    check(
      `${tag} recovery pending`,
      c.status === "proposed",
      recoveryId.toLowerCase() === c.changeId.toLowerCase(),
    );
    if (c.status === "proposed") {
      check(`${tag} executableAt`, c.executableAt, executableAt);
    }
    continue;
  }
  const [kind, payload, executableAt] = await client.readContract({
    address: gov,
    abi: poolGovernanceAbi,
    functionName: "pendingChange",
    args: [c.changeId],
  });
  check(`${tag} queued`, queued, executableAt !== 0n);
  if (queued) {
    check(`${tag} kind`, c.kind, CHANGE_KIND[kind]);
    check(`${tag} payload`, c.payload, payload);
    check(`${tag} executableAt`, c.executableAt, executableAt);
  }
}

console.log(
  `${pools.length} pool(s), ${loans.length} loan(s), ${roleByAccount.size} signer(s), ${withdrawals.length} withdrawal(s), ${changes.length} change(s) compared`,
);
if (failures > 0) {
  console.error(`${failures} difference(s)`);
  process.exit(1);
}
