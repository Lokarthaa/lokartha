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

Tokens leave a pool only to the koperasi-approved off-ramp or to the fixed fee recipient. Interest is effective (annuity) with equal monthly installments.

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

## Deploying the demo sources

The mock data sources can run on Vercel, so a zkTLS attestor can reach them over public HTTPS. Create a Vercel project from this repository with these settings:

- Root Directory: `apps/demo-sources` (leave "Include source files outside of the Root Directory" enabled, since the app uses the `@lokartha/shared` workspace package).
- Framework Preset: Hono. Leave the install command, build command and output directory at their defaults. `apps/demo-sources/vercel.json` selects the Bun runtime and sets the build command to `bun run build:vercel`, which bundles `src/serverless.ts` and the workspace packages it uses into `index.js`, the file Vercel serves.

Set these environment variables in the project: `DEMO_SOURCES_LOGIN_PASSWORD`, `DEMO_SOURCES_SESSION_SECRET`, `DEMO_SOURCES_BANK_SIGNER_KEY`, `DEMO_SOURCES_QRIS_SIGNER_KEY`, `DEMO_SOURCES_HR_SIGNER_KEY`, `DEMO_SOURCES_IDEB_SIGNER_KEY`, `DEMO_SOURCES_PERSONA_SEED` and `DEMO_SOURCES_PUBLIC_URL`. Set `DEMO_SOURCES_PUBLIC_URL` to the origin you will serve from, for example `https://sources.example.com`, because the signed proof URLs are built from it. Then add that domain to the project. `DEMO_SOURCES_HOST` and `DEMO_SOURCES_PORT` are not used on Vercel.

On Vercel the app always sets `Secure` session cookies, and it refuses to start when a variable is missing or invalid (including `DEMO_SOURCES_PUBLIC_URL`). Sessions are signed cookies, so no state is shared between instances; the login rate limit is kept in memory, so it applies per instance.

The data is synthetic and the signer keys are for testnet use only. Use throwaway values for the password and keys, never real credentials.

## Indexer

`apps/indexer` is an [Envio HyperIndex](https://docs.envio.dev) indexer. It follows the contracts and keeps a queryable copy of their state: pools (cash, outstanding principal, pause flags, settings), loans and their payments, withdrawals, delayed changes and recoveries, signers, attestations and a daily snapshot per pool. Every entity id starts with the chain id, so several chains can share one database. The indexer holds on-chain data only, with no personal data, and it can be rebuilt from block 0 at any time; a replay gives identical entities.

The indexer reads the contract addresses from `contracts/deployments/<chainId>.json` and indexes only chains that have such a file. Local anvil (31337) syncs over RPC; Base Sepolia (84532) uses Envio HyperSync. Config generation has three modes:

- With no `INDEXER_CHAINS`, every chain that has a deployment file is indexed. Without any file (a clean checkout), codegen falls back to zero-address placeholders on the local chain, which is only for typechecking and never indexes real data.
- `INDEXER_CHAINS=31337,84532` names chains explicitly. A named chain without a deployment file is an error, unless `INDEXER_PLACEHOLDERS=1` is set (the tests do this, then regenerate the default config).
- Indexing starts at block 0, or at `startBlock` of the deployment file, or at `INDEXER_START_BLOCK_<chainId>` when that variable is set (it wins over the file).

Notes for consumers of the data:

- A pool's `cash` follows the token's `Transfer` events into and out of pools the indexer already knows. A transfer to a pool address before `PoolCreated` is indexed is not counted. `idleCash` is `cash - pendingWithdrawals`, the contract's `idleCash()`.
- A signer recovery bumps `Governance.signerEpoch`. Every change that was still `proposed` then gets the status `stale`: the contract refuses to execute it, though it can still be cancelled (status `cancelled`). A change carries the `epoch` it was proposed under.
- `PoolDailySnapshot` has a row only for each day on which a pool changed. For a gap-free series, carry the last value forward.

- **Prerequisites.** Docker or Podman, for the Postgres and Hasura containers that `envio dev` starts. Base Sepolia (HyperSync) also needs an Envio API token in `.env` as `ENVIO_API_TOKEN`; the local anvil run does not.
- **Run it against anvil.** Start anvil, deploy, optionally run the demo, then start the indexer:

  ```sh
  anvil                          # terminal 1
  bun run contracts:deploy:local
  bun run contracts:demo:local
  bun run indexer:dev:local      # terminal 2: leave it running
  bun run indexer:verify:local   # terminal 3: compare the indexer with the chain
  ```

- **GraphQL.** The local run serves GraphQL at `http://127.0.0.1:8080/v1/graphql` (Hasura; the console is at `http://127.0.0.1:8080`). Entities are root fields, for example `{ Pool { id cash outstandingPrincipal } Loan { id status outstanding } }`. Run `bunx envio stop` in `apps/indexer` to stop the containers and delete the indexed data; the next run indexes again from block 0.
- **Tests.** `bun run indexer:test` runs the handlers against simulated events and needs no Docker.
