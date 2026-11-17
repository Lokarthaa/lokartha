# Lokartha

Lokartha adalah platform pinjaman UMKM lewat koperasi. Penilaian kelayakan memakai bukti arus kas yang diverifikasi dengan zkTLS, dan pencatatan pinjaman dilakukan on-chain. MVP ini hanya berjalan di testnet Base Sepolia, dengan dana dan data sintetis.

## Dokumen

- [PRD MVP Mikro](docs/PRD-Lokartha-MVP-mikro.md) adalah acuan utama: pool koperasi untuk warung dan usaha mikro.
- [PRD MVP](docs/PRD-Lokartha-MVP.md) adalah acuan untuk segmen Kecil dan Menengah.
- Spec dan rencana implementasi per milestone ada di [docs/superpowers](docs/superpowers).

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

| Skrip           | Fungsi                                                                              |
| --------------- | ----------------------------------------------------------------------------------- |
| `typecheck`     | Menjalankan `tsc --noEmit` di root, lalu `typecheck` di setiap paket `@lokartha/*`. |
| `test`          | Menjalankan semua test dengan `vitest run`.                                         |
| `lint`          | Menjalankan `biome lint .`.                                                         |
| `fmt`           | Memformat semua file dengan `biome format --write .`.                               |
| `check:ts`      | Biome CI, typecheck, dan test.                                                      |
| `check`         | Verifikasi akhir sebelum commit dan push. Saat ini sama dengan `check:ts`.          |
| `hooks:install` | Memasang git hook lefthook (pre-commit, commit-msg, pre-push).                      |
| `db:up`         | Menjalankan Postgres lokal lewat Docker Compose dan menunggu sampai sehat.          |
| `db:down`       | Menghentikan Postgres lokal.                                                        |

`check:contracts` (`forge fmt --check`, `forge build`, `forge test`) akan ditambahkan bersama setup Foundry, yang belum ada. Setelah itu `bun run check` ikut menjalankannya.

## Aturan commit

Ringkasan dari [PRD MVP Mikro bagian 11.1](docs/PRD-Lokartha-MVP-mikro.md); commitlint dan hook menegakkannya.

- Format [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `<type>(<scope>): <deskripsi>`.
- `type`: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `style`, `revert`.
- `scope` (wajib): `contracts`, `web`, `api`, `indexer`, `demo-sources`, `shared`, `docs`, `repo`.
- Deskripsi dalam bahasa Inggris, kalimat perintah, huruf kecil di awal, tanpa titik di akhir. Baris pertama ≤ 72 karakter.
- Tanpa trailer `Co-Authored-By` dan tanpa atribusi AI apa pun, di commit maupun deskripsi PR. Aturan ini dijaga penulis commit; commitlint tidak memeriksanya.
- Satu commit untuk satu fitur atau perubahan logis yang selesai. Test, lint, dan typecheck harus lolos sebelum commit.
- Dilarang `--no-verify` dan force push ke `main`.
- File instruksi agent (`CLAUDE.md`, `AGENTS.md`, dan sejenisnya) sengaja masuk `.gitignore` dan tidak pernah di-commit.

## Struktur folder

Sudah ada:

```
packages/shared/    tipe dan konstanta bersama (@lokartha/shared)
tooling/            konfigurasi commitlint dan test pemeriksa repo
docs/               PRD, spec, dan rencana implementasi per milestone
.github/            workflow CI
```

Direncanakan pada milestone berikutnya (lihat bagian 6 [PRD MVP Mikro](docs/PRD-Lokartha-MVP-mikro.md)):

```
contracts/          (direncanakan) Foundry: src/, test/, script/
apps/web/           (direncanakan) Next.js
apps/api/           (direncanakan) Hono di Bun
apps/indexer/       (direncanakan) Envio HyperIndex
apps/demo-sources/  (direncanakan) sumber data tiruan untuk zkTLS
```
