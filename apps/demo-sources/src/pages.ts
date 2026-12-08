import type { BankStatement, PersonaId } from "@lokartha/shared";
import { BANK_CSS, bankTop } from "./bank-look";
import type { ServiceDef } from "./services";

export const SYNTHETIC_LABEL = "TIRUAN — data sintetis";

const STYLE = `
body{font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
.label{background:#fff3cd;border:1px solid #d4a017;padding:.5rem .75rem;font-weight:700;text-align:center}
label{display:block;margin:.75rem 0 .25rem}
input{width:100%;padding:.5rem;box-sizing:border-box}
button{margin-top:1rem;padding:.5rem 1rem}
.error{color:#a00;font-weight:600}
`;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** The root page: a list of the mock sites, so the bare domain is not a 404. */
export function indexPage(services: readonly ServiceDef[]): string {
  const items = services
    .map(
      (s) =>
        `<li><a href="/${s.prefix}/login">${escapeHtml(s.name)}</a> · ${escapeHtml(s.description)}</li>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sumber data tiruan · ${SYNTHETIC_LABEL}</title>
<style>${STYLE}li{margin:.5rem 0}</style>
</head>
<body>
<p class="label">${SYNTHETIC_LABEL}</p>
<h1>Sumber data tiruan Lokartha</h1>
<p>Situs uji untuk bukti pendapatan. Semua data sintetis; masuk dengan id persona sebagai username dan password demo.</p>
<ul>
${items}
<li><a href="/efaktur">e-Faktur Tiruan</a> · Tagihan dan mutasi sintetis.</li>
</ul>
</body>
</html>
`;
}

function layout(service: ServiceDef, body: string): string {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(service.name)} · ${SYNTHETIC_LABEL}</title>
<style>${STYLE}</style>
</head>
<body>
<p class="label">${SYNTHETIC_LABEL}</p>
<h1>${escapeHtml(service.name)}</h1>
${body}
</body>
</html>
`;
}

export function loginPage(
  service: ServiceDef,
  error?: string,
  anyLogin = false,
  /** Where to go after logging in. */
  next?: string,
): string {
  const notice = error
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : "";
  const hint = anyLogin
    ? "Demo: masukkan username dan password apa saja."
    : "Masuk dengan id persona sebagai username dan password demo.";
  if (service.prefix === "bank") {
    return bankLoginPage(service, { notice, hint, next });
  }
  return layout(
    service,
    `<p>${escapeHtml(service.description)} ${hint}</p>
${notice}
<form method="post" action="/${service.prefix}/login">
${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
<label for="username">Username</label>
<input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Masuk</button>
</form>`,
  );
}

/** The bank a connection asked for, read from where the login continues. */
function bankFromNext(next?: string): string | null {
  if (!next) return null;
  const bank = new URLSearchParams(next.split("?")[1] ?? "").get("bank");
  return bank && /^[A-Za-z][A-Za-z ]{1,19}$/.test(bank) ? bank : null;
}

const LOGIN_CSS = `
.masuk{display:grid;gap:24px;align-items:start}
@media(min-width:860px){.masuk{grid-template-columns:1.1fr 1fr;gap:40px;padding-top:24px}}
.sambut h1{font-size:clamp(24px,4vw,34px)}
.sambut p{max-width:30rem}
.kiat{margin:20px 0 0;padding:0;list-style:none;display:grid;gap:10px}
.kiat li{display:flex;gap:10px;align-items:flex-start;font-size:14px;color:var(--mu)}
.kiat li::before{content:"";flex:none;width:18px;height:18px;margin-top:2px;border-radius:50%;background:var(--ok);box-shadow:inset 0 0 0 5px #d9f2e5}
.form-masuk h2{font-size:18px;margin-bottom:4px}
.form-masuk .demo{margin-top:12px;padding:10px 12px;border-radius:10px;background:#f3f6fa;font-size:12px;color:var(--mu)}
`;

function bankLoginPage(
  service: ServiceDef,
  parts: { notice: string; hint: string; next?: string },
): string {
  const asked = bankFromNext(parts.next);
  const bank = asked ? `Bank ${asked}` : service.name;
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(service.name)} · ${SYNTHETIC_LABEL}</title>
<style>${BANK_CSS}${LOGIN_CSS}</style>
</head>
<body>
${bankTop(bank, "Internet Banking")}
<main class="masuk">
<section class="sambut">
<h1>Selamat datang di Internet Banking ${escapeHtml(bank)}</h1>
<p class="mu">${escapeHtml(service.description)} Masuk untuk melihat rekening dan memberi izin kepada aplikasi yang meminta.</p>
<ul class="kiat">
<li>Pastikan alamat halaman benar sebelum memasukkan kata sandi.</li>
<li>Bank tidak pernah meminta kode rahasia lewat telepon atau chat.</li>
<li>Aplikasi lain hanya mendapat data yang kamu izinkan, tanpa kata sandimu.</li>
</ul>
</section>
<section class="kartu form-masuk">
<h2>Masuk</h2>
<p class="mu kecil">${escapeHtml(SYNTHETIC_LABEL)}</p>
${parts.notice}
<form method="post" action="/${service.prefix}/login">
${parts.next ? `<input type="hidden" name="next" value="${escapeHtml(parts.next)}">` : ""}
<label for="username">User ID</label>
<input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">Kata sandi</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit" class="utama">Masuk</button>
</form>
<p class="demo">${escapeHtml(parts.hint)}</p>
</section>
</main>
</body>
</html>
`;
}

/** The block that shows a link the owner can hand to another service. */
function shareBlock(url: string | undefined): string {
  if (!url) {
    return `<section class="share">
<strong>Belum ada data untuk dibagikan</strong>
<p class="muted">Akun ini tidak punya data di layanan ini, jadi tidak ada link untuk ditempel.</p>
</section>`;
  }
  return `<section class="share">
<strong>Link untuk dibagikan</strong>
<p class="muted">Tempel link ini di Lokartha supaya datamu terbaca. Link berlaku 15 menit.</p>
<input class="share-link" type="text" readonly value="${escapeHtml(url)}" onfocus="this.select()">
</section>`;
}

const SHARE_STYLE = `
.share{margin:1rem 0;padding:1rem 1.25rem;border:1px solid #dcd8cd;border-radius:.75rem;background:#fff}
.share-link{width:100%;box-sizing:border-box;margin-top:.4rem;padding:.55rem .6rem;border:1px solid #dcd8cd;border-radius:.5rem;font:inherit;font-size:.8rem}`;

export function homePage(
  service: ServiceDef,
  persona: PersonaId,
  shareUrl?: string,
): string {
  const links = service.endpoints
    .map(
      (e) =>
        `<li><a href="/${service.prefix}${e.path}">${escapeHtml(e.description)}</a></li>`,
    )
    .join("\n");
  return layout(
    service,
    `<p>Masuk sebagai <strong>${escapeHtml(persona)}</strong>.</p>
<ul>
${links}
</ul>
<style>${SHARE_STYLE}</style>
${shareBlock(shareUrl)}`,
  );
}

const BANK_STYLE = `
.bank-top{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:1rem 1.25rem;background:#0b3d2e;color:#fff;border-radius:.75rem}
.bank-top strong{font-size:1.1rem;letter-spacing:.02em}
.bank-top .demo{font-size:.72rem;font-weight:600;padding:.25rem .5rem;border:1px solid rgba(255,255,255,.45);border-radius:999px;opacity:.85}
.account{display:grid;grid-template-columns:1fr auto;gap:.25rem 1rem;margin:1rem 0;padding:1rem 1.25rem;border:1px solid #dcd8cd;border-radius:.75rem;background:#fff}
.account .label{color:#5a665f;font-size:.8rem}
.account .name{font-size:1.05rem;font-weight:700}
.account .number{color:#5a665f;font-variant-numeric:tabular-nums}
.account .balance{grid-row:span 3;text-align:right;align-self:center}
.account .balance strong{display:block;font-size:1.5rem;font-variant-numeric:tabular-nums}
.statement{width:100%;border-collapse:collapse;font-size:.9rem}
.statement th,.statement td{padding:.55rem .4rem;border-bottom:1px solid #e7e3d8;text-align:left;vertical-align:top}
.statement th{color:#5a665f;font-size:.75rem;text-transform:uppercase;letter-spacing:.04em}
.statement td.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.statement .in{color:#0b6b3a;font-weight:600}
.statement .out{color:#8a2b1e}
.statement .meta{display:block;color:#5a665f;font-size:.78rem}
.toolbar{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:1rem 0}
.toolbar a{color:#0b3d2e;font-weight:600;text-decoration:none}
.toolbar .pill{font-size:.8rem;font-weight:600;padding:.35rem .6rem;border:1px solid #c6c1b3;border-radius:999px;background:#fff;color:#0b3d2e}
.toolbar .pill.on{background:#0b3d2e;border-color:#0b3d2e;color:#fff}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:.75rem;margin:1rem 0}
.stats>div{padding:.75rem 1rem;border:1px solid #dcd8cd;border-radius:.6rem;background:#fff}
.stats .label{display:block;color:#5a665f;font-size:.75rem}
.stats strong{display:block;margin-top:.2rem;font-variant-numeric:tabular-nums}
.stats .in{color:#0b6b3a}.stats .out{color:#8a2b1e}
.foot{color:#5a665f;font-size:.78rem;margin-top:1rem}
@media(max-width:560px){.account{grid-template-columns:1fr}.account .balance{grid-row:auto;text-align:left}.statement th:nth-child(2),.statement td:nth-child(2){display:none}}
`;

const rupiah = (value: number): string => `Rp${value.toLocaleString("id-ID")}`;
const shortDate = (iso: string): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });

function maskedAccount(persona: PersonaId, seed: number): string {
  let state = 7 + seed;
  for (const char of persona)
    state = (state * 31 + char.charCodeAt(0)) % 10_000;
  return `•••• •••• ${String(state).padStart(4, "0")}`;
}

const VARIANTS: ReadonlyArray<{ id: PersonaId; label: string }> = [
  { id: "warung_qris_lancar", label: "Lancar" },
  { id: "warung_tanpa_qris", label: "Tanpa QRIS" },
  { id: "warung_celah_10_hari", label: "Ada celah" },
  { id: "warung_transfer_berputar", label: "Transfer berputar" },
];

/** A realistic-looking bank statement page for the demo. */
export function bankStatementPage(
  service: ServiceDef,
  persona: PersonaId,
  statement: BankStatement,
  options: { seed: number; anyLogin: boolean; shareUrl?: string },
): string {
  const last = statement.transactions.at(-1);
  const balance = last?.balanceAfter ?? statement.openingBalance;
  const totalIn = statement.transactions
    .filter((tx) => tx.direction === "in")
    .reduce((sum, tx) => sum + tx.amount, 0);
  const totalOut = statement.transactions
    .filter((tx) => tx.direction === "out")
    .reduce((sum, tx) => sum + tx.amount, 0);
  const nextSeed = options.seed + 1;
  const variantLinks = VARIANTS.map(
    (variant) =>
      `<a class="pill${variant.id === persona ? " on" : ""}" href="/${service.prefix}?variant=${variant.id}&seed=${options.seed}">${escapeHtml(variant.label)}</a>`,
  ).join("");
  const rows = statement.transactions
    .map((tx) => {
      const credit = tx.direction === "in";
      return `<tr>
<td>${escapeHtml(shortDate(tx.date))}</td>
<td>${escapeHtml(tx.description)}<span class="meta">${escapeHtml(tx.counterpartyName)}</span></td>
<td class="num ${credit ? "in" : "out"}">${credit ? rupiah(tx.amount) : "—"}</td>
<td class="num ${credit ? "out" : "in"}">${credit ? "—" : rupiah(tx.amount)}</td>
<td class="num">${rupiah(tx.balanceAfter)}</td>
</tr>`;
    })
    .join("");
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(service.name)}</title>
<style>${STYLE}${BANK_STYLE}${SHARE_STYLE}</style>
</head>
<body>
<div class="bank-top"><strong>${escapeHtml(service.name)}</strong><span class="demo">Data contoh</span></div>
<div class="account">
<div><span class="label">Pemilik rekening</span><div class="name">${escapeHtml(statement.accountHolderName)}</div></div>
<div><span class="label">Nomor rekening</span><div class="number">${maskedAccount(persona, options.seed)}</div></div>
<div><span class="label">Periode</span><div class="number">${escapeHtml(shortDate(statement.periodStart))} – ${escapeHtml(shortDate(statement.periodEnd))}</div></div>
<div class="balance"><span class="label">Saldo akhir</span><strong>${rupiah(balance)}</strong></div>
</div>
<div class="stats">
<div><span class="label">Uang masuk</span><strong class="in">${rupiah(totalIn)}</strong></div>
<div><span class="label">Uang keluar</span><strong class="out">${rupiah(totalOut)}</strong></div>
<div><span class="label">Transaksi</span><strong>${statement.transactions.length}</strong></div>
</div>
${shareBlock(options.shareUrl)}
<div class="toolbar">
<span class="muted">Mutasi rekening</span>
${variantLinks}
<a class="pill" href="/${service.prefix}?variant=${persona}&seed=${nextSeed}">Ganti data</a>
<a href="/${service.prefix}/api/statement?variant=${persona}&seed=${options.seed}">Unduh mutasi (JSON)</a>
</div>
<table class="statement">
<thead><tr><th>Tanggal</th><th>Keterangan</th><th class="num">Masuk</th><th class="num">Keluar</th><th class="num">Saldo</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<p class="foot" data-persona="${escapeHtml(persona)}">${escapeHtml(SYNTHETIC_LABEL)}. Bukan rekening atau bank sungguhan.</p>
</body>
</html>`;
}
