# Lokartha

Lokartha is a lending platform for micro businesses that borrow through cooperatives (koperasi). Creditworthiness is assessed from cash-flow evidence verified with zkTLS, and every loan is recorded on-chain. Each koperasi lends from its own pool; Lokartha relays all transactions but cannot move pool funds without the koperasi's signed approval.

This repository is an MVP that runs on the Base Sepolia testnet with synthetic money and data only.

## Prerequisites

- [Bun](https://bun.sh) 1.4.4 (pinned through `packageManager` in `package.json`)
- Node.js 22.15 or newer
- [Foundry](https://book.getfoundry.sh) (`forge`, `anvil`, `cast`)
- [gitleaks](https://github.com/gitleaks/gitleaks), used by the pre-commit hook
- Docker with Compose, for the local database (PostgreSQL 16 or newer is required; the migrations use `pg_has_role` with `SET`)
- [Slither](https://github.com/crytic/slither) (optional; it also runs in CI)

## Getting started

```sh
git clone --recurse-submodules https://github.com/Lokarthaa/lokartha.git
cd lokartha
bun install
bun run hooks:install
cp .env.example .env   # then fill in the values
bun run db:up
```

Secrets live only in `.env`. Set `POSTGRES_PASSWORD` before `bun run db:up`; the database listens on `127.0.0.1:54320` only.

## Scripts

Run from the repository root with `bun run <script>`.

| Script                   | Description                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                  | Full verification: `check:ts` then `check:contracts`                                                                                                    |
| `check:ts`               | Biome, typecheck and unit tests                                                                                                                         |
| `check:contracts`        | `forge fmt --check`, `forge build` (warnings fail the build) and `forge test`                                                                           |
| `typecheck`              | `tsc --noEmit` for the root and every `@lokartha/*` package                                                                                             |
| `test`                   | Unit tests with Vitest                                                                                                                                  |
| `lint` / `fmt`           | Lint or format with Biome                                                                                                                               |
| `contracts:deploy:local` | Deploy the contracts to a local anvil node and write `contracts/deployments/31337.json`                                                                 |
| `contracts:demo:local`   | Seed a demo koperasi with a Rp50,000,000 pool and run one Rp5,000,000 loan to Active                                                                    |
| `abi:export`             | Export contract ABIs to `packages/shared/src/abi` (run `forge build` first)                                                                             |
| `hooks:install`          | Install the git hooks (lefthook)                                                                                                                        |
| `db:up` / `db:down`      | Start or stop the local Postgres                                                                                                                        |
| `demo-sources:dev`       | Serve the mock data sources (bank, QRIS merchant, HR portal, credit bureau) with synthetic data; fill in the `DEMO_SOURCES_*` variables in `.env` first |
| `api:dev`                | Serve the API (Hono on Bun); fill in the API variables in `.env` first                                                                                  |

## Running the contracts locally

Start anvil in a separate terminal, then deploy and run the demo:

```sh
anvil
bun run contracts:deploy:local
bun run contracts:demo:local
```

The local scripts use anvil's public development keys. Never use them on a real network. Restart anvil before running the demo again.

To deploy to Base Sepolia, fill in the role keys and `ROLE_ADMIN_ADDRESS` in `.env` (all distinct), then from `contracts/`:

```sh
forge script script/Deploy.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL            # dry run
forge script script/Deploy.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL --broadcast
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
contracts/          Solidity contracts, tests and deploy scripts (Foundry)
apps/api/           Lokartha API: identity, applications, proofs, scoring and credit review (Hono on Bun)
apps/demo-sources/  Mock bank, QRIS merchant, HR portal and credit bureau serving synthetic data (Hono on Bun)
packages/shared/    Shared TypeScript types, constants and contract ABIs
backend/            Reserved for backend work (empty for now)
frontend/           Reserved for the web frontend (empty for now)
scripts/            Repository scripts
.github/workflows/  CI: commit lint, TypeScript, contracts, Slither, secret scan, dependency audit
```

Planned: `apps/web` (Next.js) and `apps/indexer` (Envio).
