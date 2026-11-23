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
bun run db:migrate
```

Secrets live only in `.env`. Set `POSTGRES_PASSWORD` before `bun run db:up`; the database listens on `127.0.0.1:54320` only. `db:migrate` uses `DATABASE_URL_MIGRATE`, or `DATABASE_URL` with a warning when it is empty. The API refuses to start with a superuser database login; for local development only, set `ALLOW_UNSAFE_DB_LOGIN=true` to override that.

## Database roles

The migrations create two roles without a login: `lokartha_app` (the API's grants; it cannot update or delete `audit_log`) and `lokartha_ics` (read-only access to the scoring inputs and read/insert on scores). PostgreSQL 16 or newer is required.

1. Run `bun run db:migrate` as the owner of the database objects, with that login in `DATABASE_URL_MIGRATE`.
2. Create a login for the API that is a member of `lokartha_app`, and also of `lokartha_ics` when `DATABASE_URL_ICS` is empty. Put it in `DATABASE_URL`.
3. Optionally create a scorer login that is a member of `lokartha_ics` only, and put it in `DATABASE_URL_ICS`.
4. Never run the API as the owner or as a superuser. At startup the API checks its login and exits when the login is a superuser or holds `UPDATE` on `audit_log`.

```sql
CREATE ROLE lokartha_api LOGIN PASSWORD '...' IN ROLE lokartha_app, lokartha_ics;
CREATE ROLE lokartha_scorer LOGIN PASSWORD '...' IN ROLE lokartha_ics;
```

## Scripts

Run from the repository root with `bun run <script>`.

| Script                   | Description                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                  | Full verification: `check:ts` then `check:contracts`                                                                                                    |
| `check:ts`               | Biome, typecheck and unit tests                                                                                                                         |
| `check:contracts`        | `forge fmt --check`, `forge build` (warnings fail the build) and `forge test`                                                                           |
| `typecheck`              | `tsc --noEmit` for the root and every `@lokartha/*` package                                                                                             |
| `test`                   | Unit tests with Vitest. The API chain tests deploy the contracts to a throwaway anvil node (needs Foundry); set `LOKARTHA_SKIP_CHAIN=1` to skip that    |
| `lint` / `fmt`           | Lint or format with Biome                                                                                                                               |
| `contracts:deploy:local` | Deploy the contracts to a local anvil node and write `contracts/deployments/31337.json`                                                                 |
| `contracts:demo:local`   | Seed a demo koperasi with a Rp50,000,000 pool and run one Rp5,000,000 loan to Active                                                                    |
| `abi:export`             | Export contract ABIs to `packages/shared/src/abi` (run `forge build` first)                                                                             |
| `hooks:install`          | Install the git hooks (lefthook)                                                                                                                        |
| `db:up` / `db:down`      | Start or stop the local Postgres                                                                                                                        |
| `db:migrate`             | Apply the API database migrations (`DATABASE_URL_MIGRATE`, falling back to `DATABASE_URL`)                                                              |
| `db:generate`            | Generate a Drizzle migration after a schema change in `apps/api/src/db/schema.ts`                                                                       |
| `demo-sources:dev`       | Serve the mock data sources (bank, QRIS merchant, HR portal, credit bureau) with synthetic data; fill in the `DEMO_SOURCES_*` variables in `.env` first |
| `api:dev`                | Serve the API (Hono on Bun); fill in the API variables in `.env` first                                                                                  |
| `api:dev:local`          | Like `api:dev`, against a local anvil node: fills in the chain variables and the anvil role keys, and turns on the simulated clock (deploy first)       |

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

## Running the API against a chain

`api:dev:local` covers a local anvil node. To point the API at another chain (Base Sepolia), set the `CHAIN_*` variables and the four role keys in `.env`, then start it with `bun run api:dev`.

- **Role keys.** `RELAYER_PRIVATE_KEY`, `ATTESTOR_PRIVATE_KEY`, `SCORER_PRIVATE_KEY` and `BRIDGE_PRIVATE_KEY` must be the keys of the addresses the deployment gave those roles (the `relayer`, `attestor`, `scorer` and `bridge` entries of `contracts/deployments/<chainId>.json`). At startup the API compares each key's address with the deployments file and checks that the RPC endpoint answers with `CHAIN_ID`; it exits with a message that names the role, never the key, when something differs.
- **Gas.** Fund the relayer, attestor and bridge addresses with testnet ETH. They send the API's transactions; the scorer only signs.
- **Pool creation.** `createPool` is sent from the factory's `ADMIN` key (the deployer), not by the API. `GET /koperasi/:id/pool/transaction` returns the calldata for an admin; send it from that wallet, then post the transaction hash to `POST /koperasi/:id/pool`, which checks the receipt before it stores the pool's address.
- **Relayer worker.** The worker runs inside the API process and polls every `RELAYER_POLL_MS`; there is no separate service. At most one drain runs across processes (a database advisory lock).
- **Confirmations.** `CHAIN_CONFIRMATIONS` is the number of blocks a transaction needs before its job counts as final and Rupiah moves for it. It defaults to 1 on the local chain and 3 elsewhere.
- **Stuck jobs.** As an admin, `GET /admin/relayer-jobs` lists jobs (filter by `status`, `kind` or `applicationId`) and `POST /admin/relayer-jobs/:id/requeue` puts a `failed`, `needs_reconcile` or `handler_failed` job back in the queue. `POST /admin/applications/:id/retry-disbursement` queues a reverted disbursement or burn again once its cause is gone. Each of these is audited.
- **Simulated clock.** `ALLOW_SIM_CLOCK=true` lets an admin move time forward to age a loan: `POST /admin/sim/advance` with `{ "days": <=120, "hours": <=23 }`, and with `?runDay=true` (at most 31 days) it runs each day it passes, selling QRIS sales, splitting repayments and updating collection cases. `POST /admin/sim/day` runs the day the clock is on. Both are admin only and audited. The flag is allowed only on chain 31337 (the local anvil node, whose block time follows the clock): the API refuses to start with it elsewhere, and it must stay empty in production. The clock only moves forward, so once it has advanced, new demo-source proofs and visit photos are refused; restart anvil (and redeploy) before starting a fresh application.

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
apps/api/           Lokartha API: identity, applications, proofs, scoring, credit review, approvals, disbursement and the on-chain relayer (Hono on Bun)
apps/demo-sources/  Mock bank, QRIS merchant, HR portal and credit bureau serving synthetic data (Hono on Bun)
packages/shared/    Shared TypeScript types, constants and contract ABIs
backend/            Reserved for backend work (empty for now)
frontend/           Reserved for the web frontend (empty for now)
scripts/            Repository scripts
.github/workflows/  CI: commit lint, TypeScript, contracts, Slither, secret scan, dependency audit
```

Planned: `apps/web` (Next.js) and `apps/indexer` (Envio).
