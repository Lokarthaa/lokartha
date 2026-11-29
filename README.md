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
| `indexer:codegen`        | Generate the indexer config from the deployment files and run Envio codegen                                                                             |
| `indexer:dev:local`      | Run the indexer against a local anvil node (deploy first); starts Postgres and Hasura in Docker and serves GraphQL on port 8080                         |
| `indexer:verify:local`   | Compare what the local indexer serves with the local chain (pools, loans, signers, withdrawals, delayed changes); exits 1 on any difference             |
| `indexer:test`           | Run the indexer's handler tests; no Docker needed                                                                                                       |
| `demo`                   | Run the whole loan story on a throwaway local chain and database, one command and no setup (see [Demo](#demo))                                          |

## Demo

One command runs the loan story end to end on a throwaway local setup. It needs Bun and [Foundry](https://book.getfoundry.sh) (`forge`, `anvil`, `cast`) on your `PATH`, in a clone with submodules (see [Getting started](#getting-started)), and nothing else: no Docker and no `.env`.

```sh
bun install
bun run demo
```

The demo starts its own anvil chain on a random port, deploys the contracts, creates an in-memory database with every migration and runs the API in the same process. The actors (admin, officer, manager, supervisor and the borrowers) are synthetic. The narration is in plain Indonesian, step by step, followed by a summary table. It takes about 20 seconds (longer the first time, while the contracts compile).

It runs six scenarios in order, each in a koperasi of its own:

1. A reliable warung (small shop) borrows, repays part of its installments by hand and the rest through its QRIS sales, and the loan ends fully repaid.
2. A warung with a strong cash flow but a bad credit history scores well, and the officer still rejects the loan.
3. A loan nobody pays is declared a default after more than 90 days past due and partly written off; a late payment is still recorded.
4. A rogue operator tries five calls with the relayer key; the contracts refuse every one.
5. A manager asks for a withdrawal without the supervisor: nothing is sent, the pool would refuse it, and the manager drops the request.
6. A deposit left unsettled raises a reconciliation alarm after two days, and settling it closes the alarm.

The exit code is 0 when every scenario passes and 1 when any fails or the setup cannot run. Some figures (the QRIS shares, for example) differ from run to run because the loan references are random; the totals are checked on every run. The same runner runs as an end-to-end test in the test suite, which also checks the ledger and every koperasi's escrow against its pool afterwards, and that a reconciliation leaves no alarm open.

## Deploying the demo sources

The mock data sources can run on Vercel, so a zkTLS attestor can reach them over public HTTPS. Create a Vercel project from this repository with these settings:

- Root Directory: `apps/demo-sources` (leave "Include source files outside of the Root Directory" enabled, since the app uses the `@lokartha/shared` workspace package).
- Framework Preset: Hono. Leave the install command, build command and output directory at their defaults. `apps/demo-sources/vercel.json` selects the Bun runtime and sets the build command to `bun run build:vercel`, which bundles `src/serverless.ts` and the workspace packages it uses into `index.js`, the file Vercel serves.

Set these environment variables in the project: `DEMO_SOURCES_LOGIN_PASSWORD`, `DEMO_SOURCES_SESSION_SECRET`, `DEMO_SOURCES_BANK_SIGNER_KEY`, `DEMO_SOURCES_QRIS_SIGNER_KEY`, `DEMO_SOURCES_HR_SIGNER_KEY`, `DEMO_SOURCES_IDEB_SIGNER_KEY`, `DEMO_SOURCES_PERSONA_SEED` and `DEMO_SOURCES_PUBLIC_URL`. Set `DEMO_SOURCES_PUBLIC_URL` to the origin you will serve from, for example `https://sources.example.com`, because the signed proof URLs are built from it. Then add that domain to the project. `DEMO_SOURCES_HOST` and `DEMO_SOURCES_PORT` are not used on Vercel.

On Vercel the app always sets `Secure` session cookies, and it refuses to start when a variable is missing or invalid (including `DEMO_SOURCES_PUBLIC_URL`). Sessions are signed cookies, so no state is shared between instances; the login rate limit is kept in memory, so it applies per instance.

The data is synthetic and the signer keys are for testnet use only. Use throwaway values for the password and keys, never real credentials.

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
- **Pool creation.** `createPool` is sent from the factory's `ADMIN` key (the deployer), not by the API. `GET /koperasi/:id/pool/transaction` returns the calldata for an admin; send it from that wallet, then post the transaction hash to `POST /koperasi/:id/pool` once the transaction is mined; the route checks the receipt before it stores the pool's address.
- **Relayer worker.** The worker runs inside the API process and polls every `RELAYER_POLL_MS`; there is no separate service. At most one drain runs across processes (a database advisory lock).
- **Confirmations.** `CHAIN_CONFIRMATIONS` is the number of blocks a transaction needs before its job counts as final and Rupiah moves for it. It defaults to 1 on the local chain and 3 elsewhere.
- **Stuck jobs.** As an admin, `GET /admin/relayer-jobs` lists jobs (filter by `status`, `kind` or `applicationId`) and `POST /admin/relayer-jobs/:id/requeue` puts a `failed`, `needs_reconcile` or `handler_failed` job back in the queue. `POST /admin/applications/:id/retry-disbursement` queues a reverted disbursement or burn again once its cause is gone. Each of these is audited.
- **Simulated clock.** `ALLOW_SIM_CLOCK=true` lets an admin move time forward to age a loan: `POST /admin/sim/advance` with `{ "days": <=120, "hours": <=23 }`, and with `?runDay=true` (at most 31 days) it runs each day it passes, selling QRIS sales, splitting repayments and updating collection cases. `POST /admin/sim/day` runs the day the clock is on, and `GET /admin/sim/clock` returns the clock, its offset and the chain's latest block time. All three are admin only, and the two that change anything are audited. The flag is allowed only on chain 31337 (the local anvil node, whose block time follows the clock): the API refuses to start with it elsewhere, and it must stay empty in production. The clock only moves forward, so once it has advanced, new demo-source proofs and visit photos are refused; restart anvil (and redeploy) before starting a fresh application.

## Pool governance

Cash and settings of a koperasi's pool change only with the signers' EIP-712 approvals; the API prepares what to sign, checks each signature against the signer's bound wallet and on-chain role, and the relayer sends the call. `GET /koperasi/:id/pool` shows the pool as the chain holds it (pause flags, parameters, off-ramp, idle cash, pending withdrawals, outstanding principal, the last recovery and any recovery waiting).

- **Withdrawals.** The manager asks for an amount (`POST /koperasi/:id/withdrawals`); the manager and the supervisor each prepare and sign it. The relayer sends the request, then executes it once the pool's withdrawal delay is over, and the bridge pays out to the koperasi's bank account. Any signer (officer, manager or supervisor) can cancel while it waits, and can drop a withdrawal that is still being signed with `POST /koperasi/:id/withdrawals/:wid/discard` (nothing was sent on chain, so no signature and no transaction is needed). Statuses: `signing`, `requesting`, `pending`, `executing`, `paying_out`, `paid`, `cancelling`, `cancelled`, `rejected`, and `blocked`, which means the pool refused its execution (for example because the payout account changed while it waited, or it kept reverting); a blocked withdrawal can only be cancelled. If the final burn reverts, an admin sends it again with `POST /admin/withdrawals/:id/retry-burn` once the cause is gone.
- **Delayed changes.** Five kinds: add a signer, remove a signer, set the pool parameters, set the withdrawal account, set the off-ramp. The manager and the supervisor sign a proposal, and the change runs 72 hours later. Any signer can cancel it while it waits, except the signer a removal is about. Changing the withdrawal account or the off-ramp is refused for 7 days after a recovery. A role's last signer cannot be removed, so add the new signer first and remove the old one after that executes.
- **Emergency recovery.** If signers are lost, the admin proposes a new signer set (`POST /admin/koperasi/:id/recovery/transaction` returns a transaction; the admin wallet sends it and, once the transaction is mined, posts the hash to `POST /admin/koperasi/:id/recovery`). It waits 7 days, and one manager or supervisor of the old set can cancel it in that time. Executing replaces every signer with the new set. It cancels the withdrawals still being signed, supersedes the open changes, and voids the signatures no transaction carries yet; withdrawals the pool already holds stay as they are. Koperasi memberships are not touched, so the admin should update them to match the new signers after a recovery. The API never holds the admin key. If a recovery shows `lastError` `RecoveryMismatch` or `ExecutedOutOfBand`, the chain changed outside the API: check the governance on chain before doing anything else.
- **Emergency pause.** The admin wallet pauses one pool or all pools (`/admin/koperasi/:id/pause`, `/admin/pause-all`, and the matching unpause routes each return a transaction to send, then take its hash once the transaction is mined). While a pool is paused, requests for new applications, reviews, approvals, disbursements and withdrawals answer `POOL_PAUSED`. Withdrawal, change and recovery executions wait until the pool is unpaused. Repayments, QRIS splits and cancellations keep working.

## Reconciliation and transparency

- **Daily check.** At the end of each simulated day (`POST /admin/sim/day`, or an advance with `runDay=true`) the API compares every pool with the escrow ledger: the escrow must equal the pool's tokens plus the tokens still on their way to be burned (from the relayer's jobs). It also looks for deposits recorded but not minted for more than a simulated day, and checks that every QRIS repayment split of the day reached the pool (settled or on its way) or was given back. The check only reads and never corrects a balance. `POST /admin/reconciliation/run` runs it on demand (for one koperasi with `{ "koperasiId": ... }`, or for all of them), and `GET /admin/reconciliation` lists the runs and the open alarms (`?koperasiId`, `?status`, `?alarms=all`), a page of 50 by default (`?limit` up to 200).
- **Alarms.** A run that finds a difference opens an alarm: `escrow_mismatch`, `deposit_held` or `qris_gap`. The koperasi's signers and the admins get a notice; its message names no one. An alarm closes by itself when a later run finds its cause gone (settle the held deposit, for example), or an admin closes it with a note through `POST /admin/reconciliation/alarms/:id/resolve`. Closing an alarm records the note and the admin; it moves nothing.
- **Pool dashboard.** `GET /pools/:koperasiId` is for the active members of that koperasi, whatever their role. It returns the pool's figures read at one block (idle cash, outstanding principal, pending withdrawals, written-down total, interest received, pause flags), its loans by a shortened reference, the newest events with their transaction hashes (`?before=` pages older ones) and the last reconciliation. It holds no personal data: no name, id, wallet or application.
- **Proof binding.** `GET /applications/:id/proof-binding` is for the borrower of an application. It returns the application reference and the applicant reference that a proof must be bound to, so a proof made for another application or applicant is refused.
- **Admin overview.** `GET /admin/koperasi/overview` lists every koperasi with its pool state, pause flags, idle cash, outstanding principal, loans by status, open alarms and last reconciliation, the chain figures read at one block.
- **Demo scenarios.** Admin only, and only with `ALLOW_SIM_CLOCK=true` on the local chain (otherwise `404 SCENARIO_DISABLED`).
  - `POST /admin/scenarios/held-deposit` with `{ "koperasiId", "amount" }` records a deposit and leaves it unsettled; the `deposit_held` alarm opens once two simulated days have passed (advance with `runDay=true`).
  - `POST /admin/scenarios/rogue-operator` with `{ "koperasiId" }` simulates five calls from the relayer key (`eth_call` at one block: nothing is sent, queued or changed, and no chain state is made for it) and returns the contract error that refused each. The signatures are made with a fresh key over the real approval message, in the names of the koperasi's real signers (confirmed on chain, never returned): the right message from the wrong key. When a role has no signer on chain, the forged approval uses a fresh unregistered address instead, `subject` says `unregistered_signers`, and `expected` may be false. The attempts are paying out a loan that was never approved (`InvalidStatus`), proposing to send the pool's payouts to the relayer (`InvalidSignature`; the answer also says whether the off-ramp already is the relayer's address), requesting a withdrawal of the pool's whole cash with forged signatures (`InvalidSignature`), with an officer where the manager is due (`WrongSignerRole`), and with no supervisor (`ApprovalCountMismatch`). Each attempt says what it used (`subject`, such as `under_review_loan` or `no_loan`, `pool_cash` or `empty_pool`) and whether the refusal is the guard it is about (`expected`); a pause or an empty pool is reported as that refusal, not as the guard. It shows these guards only; it does not prove the pool is safe against every other call. If a call would have gone through, or the node gives no contract answer, the scenario answers 500 and logs an error.
  - A person who is not an admin gets a plain 404 from every scenario route.
- **Simulator.** `GET /simulator?poolValue&utilizationBps&lossRateBps&aprBps&termWeeks` is open to any signed-in user. It projects one lending cycle of a pool with the contract's interest arithmetic and no service fee, and returns interest earned, loss written down and net return in Rupiah (rounded down, with the exact units; the net return can be negative). `poolValue` is whole Rupiah from 1 to 1,000,000,000,000, the rates are 0 to 10000 basis points (`aprBps` at most 3600) and `termWeeks` is 2 to 12.
- **Known limitations.** A manual reconciliation run between two simulated days can briefly open a `qris_gap` that closes on the next day. QRIS sales are refused for a day the database clock has not reached.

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

## Security notes

This is an MVP for a testnet, not production software.

- **Testnet only, synthetic data.** It runs on Base Sepolia (or a local node) with test tokens and generated data. Do not use real funds, real personal data or real third-party sessions.
- **Secrets.** They live in `.env`, which is never committed. Production would hold signing keys in a KMS or an HSM, not in environment variables.
- **Custody fence.** Pool funds leave only to the koperasi-approved off-ramp and with the koperasi's signed approvals, and that holds on the token side only. Moving Rupiah at the bank is not controlled by the contracts, so every bank instruction must cite an on-chain action; the daily reconciliation simulates that check by comparing the escrow ledger with the pools.
- **Database login.** The API's database login is a trust boundary. The ledger and audit triggers protect against bugs in the application, not against someone who holds that login.
- **Admin and pauser keys.** The admin wallet holds them; the API never does.
- **Demo keys.** The demo and the local scripts use anvil's public development keys. Never point them at a real network; the demo refuses any chain but 31337.
- **No audit.** The contracts and the API are not a substitute for a professional security audit.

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
apps/indexer/       Envio indexer: pools, loans, payments, withdrawals, governance and attestations (GraphQL)
apps/demo-sources/  Mock bank, QRIS merchant, HR portal and credit bureau serving synthetic data (Hono on Bun)
packages/shared/    Shared TypeScript types, constants and contract ABIs
backend/            Reserved for backend work (empty for now)
frontend/           Reserved for the web frontend (empty for now)
scripts/            Repository scripts
.github/workflows/  CI: commit lint, TypeScript, contracts, Slither, secret scan, dependency audit
```

Planned: `apps/web` (Next.js).
