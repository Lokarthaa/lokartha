# Lokartha indexer (Envio HyperIndex)

Indexes Base Sepolia (chain 84532) pool creation, the loan lifecycle and
attestations:

- `KoperasiPoolFactory.PoolCreated` registers each new pool clone dynamically
  and stores a `Pool` row.
- `KoperasiPool` events keep one `Loan` row per on-chain loan id.
- `AttestationRegistry.AttestationRecorded` stores `Attestation` rows.

## Deployment addresses

`config.yaml` holds the Base Sepolia addresses from
`contracts/deployments/84532.json` and starts at the deployment block. After a
redeploy, copy `koperasiPoolFactory` and `attestationRegistry` into it and set
`start_block` to the new deployment block.

`KoperasiPool` has no address on purpose: pools are EIP-1167 clones registered
from `PoolCreated`.

## Environment

One env file lives at the repository root (`.env.local`). The only variable
this app needs is `ENVIO_API_TOKEN` (`envio.dev` > API tokens). Local `envio dev`
also needs Docker (Postgres + Hasura at http://localhost:8080, secret
`testing`).

## Commands

```sh
bun run --filter @lokartha/indexer codegen
bun run --filter @lokartha/indexer dev
```
