# Lokartha

Lokartha is a lending platform for micro businesses that borrow through cooperatives (koperasi). Creditworthiness is assessed from cash-flow evidence verified with zkTLS, and every loan is recorded on-chain. Each koperasi lends from its own pool; Lokartha relays all transactions but cannot move pool funds without the koperasi's signed approval.

This repository is an MVP that runs on the Base Sepolia testnet with synthetic money and data only.

## Prerequisites

- [Bun](https://bun.sh) 1.4.4 (pinned through `packageManager` in `package.json`)
- Node.js 22.15 or newer
- [Foundry](https://book.getfoundry.sh) (`forge`, `anvil`, `cast`)
- [gitleaks](https://github.com/gitleaks/gitleaks), used by the pre-commit hook
- A [Supabase](https://supabase.com) project, for the database
- [Slither](https://github.com/crytic/slither) (optional; it also runs in CI)

## Getting started

```sh
git clone --recurse-submodules https://github.com/Lokarthaa/lokartha.git
cd lokartha
bun install
bun run hooks:install
cp .env.example .env.local   # then fill in the values
```

Secrets live only in `.env.local`. Each variable in `.env.example` says where its value comes from: Supabase for `DATABASE_URL`, the Privy dashboard for the `PRIVY_*` values, `openssl rand -hex 32` for the server secrets and `cast wallet new` for the testnet keys.

## Scripts

Run from the repository root with `bun run <script>`.

| Script                   | Description                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `dev`                    | Next.js app (UI and the API under `/api`) on http://localhost:3000                      |
| `dev:local`              | Same, pointed at a local anvil node and `contracts/deployments/31337.json`              |
| `relayer`                | The relayer worker that sends queued contract calls; run it next to `dev`               |
| `db:generate`            | Generate a migration into `supabase/migrations` from `packages/server/src/db/schema.ts` |
| `demo:seed`              | Seed a demo koperasi, its pool on local anvil and an active borrower                    |
| `check`                  | Full verification: `check:ts` then `check:contracts`                                    |
| `check:ts`               | Biome, typecheck and unit tests                                                         |
| `check:contracts`        | `forge fmt --check`, `forge build` (warnings fail the build) and `forge test`           |
| `typecheck`              | `tsc --noEmit` for the root and every `@lokartha/*` package                             |
| `test`                   | Unit tests with Vitest                                                                  |
| `lint` / `fmt`           | Lint or format with Biome                                                               |
| `contracts:deploy:local` | Deploy the contracts to a local anvil node and write `contracts/deployments/31337.json` |
| `contracts:demo:local`   | Seed a demo koperasi with a Rp50,000,000 pool and run one Rp5,000,000 loan to Active    |
| `abi:export`             | Export contract ABIs to `packages/shared/src/abi` (run `forge build` first)             |
| `hooks:install`          | Install the git hooks (lefthook)                                                        |

## Running the contracts locally

Start anvil in a separate terminal, then deploy and run the demo:

```sh
anvil
bun run contracts:deploy:local
bun run contracts:demo:local
```

The local scripts use anvil's public development keys. Never use them on a real network. Restart anvil before running the demo again.

To deploy to Base Sepolia, fill in `CHAIN_RPC_URL`, the role keys and `ROLE_ADMIN_ADDRESS` in
`.env.local` (all distinct; fund the deployer with Base Sepolia ETH), then:

```sh
set -a; . ./.env.local; set +a
cd contracts
forge script script/Deploy.s.sol --rpc-url "$CHAIN_RPC_URL"             # dry run
forge script script/Deploy.s.sol --rpc-url "$CHAIN_RPC_URL" --broadcast
```

A broadcast writes `contracts/deployments/<chainId>.json`.

## Contracts

| Contract              | Role                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `KoperasiPoolFactory` | Holds global roles and creates one pool and one governance contract per koperasi (EIP-1167 clones)      |
| `KoperasiPool`        | Holds the koperasi's cash and records loans: origination, disbursement, repayment, default, withdrawals |
| `PoolGovernance`      | Koperasi signers (officer, manager, supervisor), EIP-712 approvals, time-locked changes and recovery    |
| `AttestationRegistry` | Records attestations of verified cash-flow evidence as salted commitments; no personal data on-chain    |
| `MockIDRX`            | Test token mirroring the Rupiah escrow balance; only the bridge role can mint into a pool               |

Tokens leave a pool only to the koperasi-approved off-ramp or to the fixed fee recipient. Interest is effective (annuity) with equal weekly installments.

## Project structure

```
apps/
  web/                Next.js: pages, and every API endpoint as a route handler in src/app/api
  demo-sources/       Mock bank, QRIS, payroll and iDeb sources that sign zkTLS-style proofs
packages/
  server/             Domain code behind /api: routes, services, auth, Drizzle schema, relayer
  shared/             Types, ICS scoring, PRD lending math, contract ABIs
contracts/            Solidity contracts, tests, Foundry deploy scripts (script/) and repo tooling (scripts/)
supabase/migrations/  Every database migration (Supabase CLI layout, generated by drizzle-kit)
docs/                 PRD
.github/workflows/    CI: commit lint, TypeScript, contracts, Slither, secret scan, dependency audit
```

Each file in `apps/web/src/app/api/**/route.ts` serves one endpoint of the router in
`packages/server`; a test fails when an endpoint has no route file. The relayer is a separate
long-running process (`bun run relayer`), because route handlers cannot run background work.

### Database

The database is Supabase Postgres, migrated by hand: run each new file in `supabase/migrations`, in
name order, in the Supabase SQL editor. `bun run db:generate` writes the SQL for a change to
`packages/server/src/db/schema.ts`; the tests apply the same files to an in-memory database.

### Financing (PRD)

Grade A is approved and funded at once; B and C wait for the koperasi officer; D is rejected.
Each loan is funded by the koperasi's junior capital (20% micro, 15% small) and the Senior Pool,
recorded as an ERC-3525 SFT, paid out to the mock neobank card and repaid down the waterfall.
These ledgers live in the database for now; the contracts do not yet carry tranches or SFTs.
