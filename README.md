# Lokartha

Lokartha is a lending platform for micro businesses that borrow through cooperatives (koperasi). Creditworthiness is assessed from cash-flow evidence verified with zkTLS, and every loan is recorded on-chain. Each koperasi lends from its own pool; Lokartha relays all transactions but cannot move pool funds without the koperasi's signed approval.

This repository is an MVP that runs on the Base Sepolia testnet with synthetic money and data only.

## Prerequisites

- [Bun](https://bun.sh) 1.4.4 (pinned through `packageManager` in `package.json`)
- Node.js 22.15 or newer
- [Foundry](https://book.getfoundry.sh) (`forge`, `anvil`, `cast`)
- [gitleaks](https://github.com/gitleaks/gitleaks), used by the pre-commit hook
- Docker with Compose, for the local database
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

| Script              | Description                                                                   |
| ------------------- | ----------------------------------------------------------------------------- |
| `check`             | Full verification: `check:ts` then `check:contracts`                          |
| `check:ts`          | Biome, typecheck and unit tests                                               |
| `check:contracts`   | `forge fmt --check`, `forge build` (warnings fail the build) and `forge test` |
| `typecheck`         | `tsc --noEmit` for the root and every `@lokartha/*` package                   |
| `test`              | Unit tests with Vitest                                                        |
| `lint` / `fmt`      | Lint or format with Biome                                                     |
| `hooks:install`     | Install the git hooks (lefthook)                                              |
| `db:up` / `db:down` | Start or stop the local Postgres                                              |

## Project structure

```
contracts/          Foundry project (OpenZeppelin Contracts, forge-std)
packages/shared/    Shared TypeScript types and constants
scripts/            Repository scripts
.github/workflows/  CI: commit lint, TypeScript, contracts, Slither, secret scan, dependency audit
```

Planned: core contracts in `contracts/src`, `apps/api` (Hono on Bun), `apps/web` (Next.js), `apps/indexer` (Envio) and `apps/demo-sources` (mock data sources for zkTLS).
