# Lokartha

Lokartha adalah platform pinjaman UMKM lewat koperasi. Penilaian kelayakan memakai bukti arus kas yang diverifikasi dengan zkTLS, dan pencatatan pinjaman dilakukan on-chain. MVP ini hanya berjalan di testnet Base Sepolia, dengan dana dan data sintetis.

## Dokumen

PRD (MVP Mikro sebagai acuan utama, MVP untuk segmen Kecil dan Menengah), spec, dan rencana implementasi per milestone disimpan lokal di `docs/` dan tidak di-commit.

## Prasyarat

- [Bun](https://bun.sh) 1.4.4 (dipin lewat `packageManager` di `package.json`).
- Node.js ≥ 22.15.
- `gitleaks` sebagai biner sistem. Hook pre-commit menjalankannya pada setiap commit, jadi tanpa `gitleaks` semua commit gagal.
- [Foundry](https://book.getfoundry.sh) (`forge`). Wajib untuk commit yang menyertakan file `contracts/**/*.sol`, karena hook menjalankan `forge fmt --check`.
- Docker dengan Compose, untuk `bun run db:up`. Pengguna harus bisa mengakses Docker daemon.
- Slither (opsional, untuk analisis statis kontrak di lokal).

## Setup pertama

```sh
bun install
bun run hooks:install
cp .env.example .env   # lalu isi nilainya
bun run db:up
```

Rahasia hanya disimpan di `.env`, yang tidak pernah di-commit. Isi `POSTGRES_PASSWORD` di `.env` sebelum `bun run db:up`; tanpa itu Compose menolak berjalan. Database Postgres hanya mendengarkan di `127.0.0.1:54320`.

## Skrip

Semua dijalankan dari root repo dengan `bun run <skrip>`.

| Skrip                    | Fungsi                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------- |
| `typecheck`              | Menjalankan `tsc --noEmit` di root, lalu `typecheck` di setiap paket `@lokartha/*`.                     |
| `test`                   | Menjalankan semua test dengan `vitest run`.                                                             |
| `lint`                   | Menjalankan `biome lint .`.                                                                             |
| `fmt`                    | Memformat semua file dengan `biome format --write .`.                                                   |
| `check:ts`               | Biome CI, typecheck, dan test.                                                                          |
| `check:contracts`        | `forge fmt --check`, `forge build` (peringatan dianggap gagal), dan `forge test`.                       |
| `check`                  | Verifikasi akhir sebelum push: `check:ts` lalu `check:contracts`.                                       |
| `contracts:deploy:local` | Men-deploy kontrak ke anvil lokal (`127.0.0.1:8545`) dan menulis `contracts/deployments/31337.json`.    |
| `contracts:demo:local`   | Menjalankan demo di anvil: Koperasi Sejahtera, setoran Rp50 juta, satu pinjaman Rp5 juta sampai Active. |
| `abi:export`             | Menghasilkan ABI kontrak ke `packages/shared/src/abi/index.ts` dari `contracts/out`.                    |
| `hooks:install`          | Memasang git hook lefthook (pre-commit, commit-msg, pre-push).                                          |
| `db:up`                  | Menjalankan Postgres lokal lewat Docker Compose dan menunggu sampai sehat.                              |
| `db:down`                | Menghentikan Postgres lokal.                                                                            |

## Jalankan lokal

Jalankan anvil di terminal terpisah, lalu deploy dan demo dari root repo:

```sh
anvil
bun run contracts:deploy:local
bun run contracts:demo:local
```

Skrip ini memakai kunci pengembangan bawaan anvil yang bersifat publik. Kunci itu hanya untuk anvil lokal dan tidak boleh dipakai di jaringan mana pun yang nyata. Demo hanya berjalan di chain 31337 dan membuat koperasi bernama tetap, jadi jalankan ulang `anvil` sebelum mengulang demo. Untuk Base Sepolia, isi kelima kunci peran di `.env` (semuanya harus berbeda), lalu jalankan `forge script script/Deploy.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL` dari `contracts/` (tambahkan `--broadcast` bila sudah yakin; tanpa `--broadcast` tidak ada file deployment yang ditulis). Hasil broadcast non-lokal di `contracts/broadcast/` dan `contracts/deployments/<chainId>.json` sengaja tidak di-ignore, supaya catatan deployment Base Sepolia yang nyata bisa di-commit. Perintah `bun run abi:export` membutuhkan `forge build` lebih dulu.

## Aturan commit

Ringkasan dari PRD MVP Mikro bagian 11.1. commitlint dan hook menegakkan formatnya.

- Format [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `<type>(<scope>): <deskripsi>`.
- `type`: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `style`, `revert`.
- `scope` (wajib): `contracts`, `web`, `api`, `indexer`, `demo-sources`, `shared`, `docs`, `repo`.
- Deskripsi dalam bahasa Inggris, kalimat perintah, huruf kecil di awal, tanpa titik di akhir. Baris pertama ≤ 72 karakter.
- Tanpa trailer `Co-Authored-By` dan tanpa atribusi AI apa pun, di commit maupun deskripsi PR. Aturan ini dijaga penulis commit; commitlint tidak memeriksanya.
- Satu commit untuk satu fitur atau perubahan logis yang selesai. Test, lint, dan typecheck harus lolos sebelum commit.
- Dilarang `--no-verify` dan force push ke `main`.
- File instruksi agent (`CLAUDE.md`, `AGENTS.md`, dan sejenisnya), `docs/`, dan `tooling/` sengaja masuk `.gitignore` dan tidak pernah di-commit.

## Struktur folder

Sudah ada:

```
contracts/          Foundry: OpenZeppelin v5.6.1 dan forge-std (submodule di lib/)
packages/shared/    tipe dan konstanta bersama (@lokartha/shared)
scripts/            skrip pemeriksaan kontrak
.github/            workflow CI
```

Direncanakan pada milestone berikutnya (lihat bagian 6 PRD MVP Mikro):

```
contracts/src/      (direncanakan) kontrak M1
apps/web/           (direncanakan) Next.js
apps/api/           (direncanakan) Hono di Bun
apps/indexer/       (direncanakan) Envio HyperIndex
apps/demo-sources/  (direncanakan) sumber data tiruan untuk zkTLS
```
