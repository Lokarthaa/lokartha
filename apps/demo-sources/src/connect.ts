/**
 * Connecting the mock bank to Lokartha, the way a real data connection feels:
 * the owner logs in at the bank, picks what the account holds, allows it, and
 * lands back in the app with a short-lived code. The app's server swaps that
 * code for signed proofs. Pages are plain forms; the mock bank runs no script.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type BankStatement,
  BindingRef,
  buildInvoice,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
  SAMPLE_BUYER,
  signInvoiceProof,
  sixMonthHistory,
} from "@lokartha/shared";
import { z } from "zod";
import { BANK_CSS, bankTop, escapeHtml } from "./bank-look";
import type { DemoSourcesConfig } from "./config";
import { signServiceProof } from "./proofs";
import { SERVICES } from "./services";

/** The account conditions on offer; a test checks what each one leads to. */
export const BANK_PROFILES = [
  {
    id: "warung_qris_lancar",
    label: "Usaha lancar",
    expected: { passes: true, grade: "A" },
  },
  {
    id: "warung_transfer_berputar",
    label: "Uang sering bolak-balik antar rekening",
    expected: { passes: true, grade: "C" },
  },
  {
    id: "warung_pinjol_tersembunyi",
    label: "Sedang punya banyak cicilan",
    expected: { passes: false, grade: "C" },
  },
  {
    id: "warung_kol3_arus_kas_bagus",
    label: "Punya pinjaman macet",
    expected: { passes: false, grade: "D" },
  },
  {
    id: "warung_celah_10_hari",
    label: "Ada 10 hari tanpa catatan",
    expected: { passes: false, grade: "D" },
  },
] as const;

const CODE_TTL_MS = 10 * 60_000;
/** How many days of QRIS sales each choice keeps; all of them for six months. */
const QRIS_DAYS = { "6": null, "3": 90, "0": 0 } as const;
const MONTH_DAYS = 30;
const DAY_MS = 86_400_000;
const SHOWN_ROWS = 15;

/** An empty form field means "leave it as it is". */
const optionalNumber = (schema: z.ZodType<number>) =>
  z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    schema.optional(),
  );
const whole = (min: number, max: number) =>
  z.coerce.number().int().min(min).max(max);

export const Choice = z.object({
  product: z.enum(["cashflow", "invoice"]),
  bank: z
    .string()
    .regex(/^[A-Za-z][A-Za-z ]{1,19}$/)
    .default("Tiruan"),
  kondisi: z.enum(PERSONA_IDS).default("warung_qris_lancar"),
  /** How long the business has taken QRIS payments, in months. */
  qris: z.enum(["6", "3", "0"]).default("6"),
  /** Money coming in per month; the account's own when left empty. */
  pemasukan: optionalNumber(whole(500_000, 1_000_000_000)),
  nilai: whole(1_000_000, 100_000_000_000).default(80_000_000),
  tempo: whole(1, 365).default(45),
  status: z.enum(["BELUM_DIBAYAR", "SUDAH_DIBAYAR"]).default("BELUM_DIBAYAR"),
  pembeli: z.string().trim().min(1).max(120).default(SAMPLE_BUYER),
  bayar: whole(0, 3).default(3),
});
export type Choice = z.infer<typeof Choice>;

export const ConnectedRequest = z.strictObject({
  code: z.string().max(2048),
  applicationRef: BindingRef,
  applicantRef: BindingRef,
});

/** Where a connection may send the browser back: the app, or this machine. */
export function allowedReturn(
  value: string | undefined,
  config: Pick<DemoSourcesConfig, "appOrigins" | "production">,
): URL | null {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return null;
  }
  const local =
    !config.production &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  return local || (config.appOrigins ?? []).includes(url.origin) ? url : null;
}

const mac = (secret: string, body: string): Buffer =>
  createHmac("sha256", secret).update(`consent:${body}`).digest();

export function signCode(
  secret: string,
  choice: Choice,
  nowMs: number,
): string {
  const body = Buffer.from(
    JSON.stringify({ ...choice, exp: nowMs + CODE_TTL_MS }),
  ).toString("base64url");
  return `${body}.${mac(secret, body).toString("base64url")}`;
}

export function readCode(
  secret: string,
  code: string,
  nowMs: number,
): Choice | null {
  const [body = "", signature = ""] = code.split(".");
  const given = Buffer.from(signature, "base64url");
  const expected = mac(secret, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null;
  }
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  const choice = Choice.safeParse(payload);
  return choice.success && nowMs < payload.exp ? choice.data : null;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const total = (statement: BankStatement, direction: "in" | "out") =>
  sum(
    statement.transactions
      .filter((tx) => tx.direction === direction)
      .map((tx) => tx.amount),
  );

const monthsOf = (statement: BankStatement): number =>
  ((Date.parse(statement.periodEnd) - Date.parse(statement.periodStart)) /
    DAY_MS +
    1) /
  MONTH_DAYS;

/** Every amount scaled so the money coming in matches, balances recomputed. */
export function scaleStatement(
  statement: BankStatement,
  monthlyIn: number,
): BankStatement {
  const current = total(statement, "in") / monthsOf(statement);
  if (current <= 0) return statement;
  const factor = monthlyIn / current;
  let balance = Math.round(statement.openingBalance * factor);
  return {
    ...statement,
    openingBalance: balance,
    transactions: statement.transactions.map((tx) => {
      const amount = Math.round(tx.amount * factor);
      balance += tx.direction === "in" ? amount : -amount;
      return { ...tx, amount, balanceAfter: balance };
    }),
  };
}

/** The account as chosen at the bank, with six months of history. */
function accountOf(
  choice: Choice,
  personaData: (id: PersonaId) => PersonaData,
): PersonaData {
  const { qris, ...data } = sixMonthHistory(personaData(choice.kondisi));
  const keep = QRIS_DAYS[choice.qris];
  const from =
    keep === null
      ? ""
      : new Date(Date.parse(data.statement.periodEnd) - (keep - 1) * DAY_MS)
          .toISOString()
          .slice(0, 10);
  const settlements = (qris?.settlements ?? []).filter(
    (row) => row.date >= from,
  );
  return {
    ...data,
    statement: choice.pemasukan
      ? scaleStatement(data.statement, choice.pemasukan)
      : data.statement,
    ...(qris && keep !== 0 && settlements.length > 0
      ? { qris: { ...qris, settlements } }
      : {}),
  };
}

/** The signed data a code stands for, bound to one request. */
export async function connectedProofs(input: {
  choice: Choice;
  binding: { applicationRef: string; applicantRef: string };
  personaData: (id: PersonaId) => PersonaData;
  config: DemoSourcesConfig;
  baseUrl: string;
  nowMs: number;
}) {
  const { choice, binding, config, baseUrl } = input;
  const data = accountOf(choice, input.personaData);
  const timestampS = Math.floor(input.nowMs / 1000);
  const proofOf = (prefix: "bank" | "ideb" | "qris") => {
    const service = SERVICES.find((row) => row.prefix === prefix);
    if (!service) throw new Error(`no ${prefix} service`);
    return signServiceProof({
      service,
      payload:
        prefix === "bank"
          ? data.statement
          : prefix === "ideb"
            ? data.ideb
            : (data.qris as NonNullable<PersonaData["qris"]>),
      request: binding,
      baseUrl,
      timestampS,
      privateKey: config.signerKeys[service.kind],
    });
  };
  const invoiceProof =
    choice.product === "invoice"
      ? // ASSUMPTION (demo): the bank's key also signs the sample e-Faktur.
        await signInvoiceProof({
          url: `${baseUrl.replace(/\/+$/, "")}/bank/api/connected-proofs`,
          payload: buildInvoice({
            sellerName: data.statement.accountHolderName,
            buyerName: choice.pembeli,
            amount: choice.nilai,
            termDays: choice.tempo,
            paid: choice.status === "SUDAH_DIBAYAR",
            payments: choice.bayar,
            today: new Date(input.nowMs).toISOString().slice(0, 10),
            // One invoice per request, so two demo users never share one.
            serial: binding.applicationRef,
          }),
          binding,
          timestampS,
          privateKey: config.signerKeys.bank,
        })
      : undefined;
  return {
    proof: await proofOf("bank"),
    creditProof: await proofOf("ideb"),
    // QRIS sales, when the account has any: grade B asks for them.
    ...(data.qris ? { qrisProof: await proofOf("qris") } : {}),
    ...(invoiceProof ? { invoiceProof } : {}),
  };
}

const rupiah = (value: number): string => `Rp${value.toLocaleString("id-ID")}`;
const tanggal = (iso: string, year = false): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("id-ID", {
    day: "2-digit",
    month: "short",
    ...(year ? { year: "numeric" } : {}),
    timeZone: "UTC",
  });

/** A steady account number from the account's fingerprint, mostly hidden. */
function nomorRekening(fingerprint: string): string {
  let state = 7;
  for (const char of fingerprint)
    state = (state * 31 + char.charCodeAt(0)) % 10_000;
  return `•••• •••• ${String(state).padStart(4, "0")}`;
}

const STYLE = `
.langkah{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 20px;padding:0;list-style:none;font-size:13px;font-weight:600;color:var(--mu)}
.langkah li{display:flex;align-items:center;gap:8px}
.langkah li+li::before{content:"";width:22px;height:1px;background:#c9d2df}
.langkah .no{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#dfe5ee;color:var(--tx);font-size:12px}
.langkah .sudah .no{background:var(--ok);color:#fff}
.langkah .kini{color:var(--tx)}
.langkah .kini .no{background:var(--b2);color:#fff}
.tata{display:grid;gap:16px;align-items:start}
@media(min-width:900px){.tata{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:24px}.kanan{position:sticky;top:16px}}
.tata>*{min-width:0}
.kanan{display:flex;flex-direction:column;gap:16px}
.kanan .izin{order:-1}
.kanan .kartu+.kartu{margin-top:0}
.rek{position:relative;overflow:hidden;padding:22px;border-radius:18px;background:linear-gradient(135deg,var(--b) 0%,var(--b2) 70%,#3a7bd5 100%);color:#fff;box-shadow:0 10px 30px -12px rgb(12 45 85 / .6)}
.rek::after{content:"";position:absolute;right:-60px;top:-60px;width:200px;height:200px;border-radius:50%;background:rgb(255 255 255 / .08)}
.rek-atas{display:flex;justify-content:space-between;gap:12px;font-size:13px;opacity:.9}
.rek-nama{margin-top:14px;font-size:17px;font-weight:700}
.rek-no{font-variant-numeric:tabular-nums;letter-spacing:.08em;opacity:.85;font-size:14px}
.rek-saldo{margin-top:18px;font-size:12px;opacity:.8}
.rek-saldo b{display:block;font-size:clamp(26px,5vw,32px);line-height:1.15;opacity:1;font-variant-numeric:tabular-nums}
.ringkas{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:16px}
.ringkas div{padding:12px 14px;border:1px solid var(--ln);border-radius:12px;background:#fff;min-width:0}
.ringkas span{display:block;font-size:12px;color:var(--mu)}
.ringkas b{display:block;margin-top:2px;font-size:15px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ringkas .masuk b{color:var(--ok)}.ringkas .keluar b{color:var(--no)}
.mutasi-kepala{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px}
.mutasi-kepala h2{margin:0}
table{width:100%;border-collapse:collapse;font-size:14px}
th{padding:10px 8px;border-bottom:1px solid var(--ln);color:var(--mu);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;text-align:left;background:#f6f8fb}
td{padding:12px 8px;border-bottom:1px solid #edf1f6;vertical-align:top}
tr:last-child td{border-bottom:0}
.tgl{white-space:nowrap;color:var(--mu);font-size:13px}
.ket b{display:block;font-weight:600;overflow-wrap:break-word}
.ket span{display:block;font-size:12px;color:var(--mu)}
.uang{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.uang .cr{color:var(--ok);font-weight:700}.uang .db{color:var(--tx)}
.jenis{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:6px;font-size:10px;font-weight:800}
.jenis.cr{background:#dcf3e6;color:var(--ok)}.jenis.db{background:#fde4e1;color:var(--no)}
td.saldo-kol{color:var(--mu);font-size:13px}
@media(max-width:560px){main{padding:18px 14px 40px}.kartu{padding:16px}.saldo-kol{display:none}tbody tr:nth-child(n+7){display:none}td,th{padding-left:6px;padding-right:6px}.tgl{font-size:12px}.ringkas{grid-template-columns:1fr 1fr}.ringkas div:last-child{grid-column:1/-1}}
.izin{border-top:4px solid var(--b2)}
.peminta{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.peminta .app{flex:none;width:44px;height:44px;border-radius:12px;background:#e7f4ec;color:var(--ok);display:grid;place-items:center;font-weight:800}
.peminta b{display:block;font-size:16px;color:var(--tx)}
.peminta span{font-size:13px;color:var(--mu)}
.akses{margin:0;padding:0;list-style:none;display:grid;gap:10px}
.akses li{display:flex;gap:10px;font-size:14px}
.akses li::before{content:"✓";flex:none;width:20px;height:20px;border-radius:50%;background:#dcf3e6;color:var(--ok);display:grid;place-items:center;font-size:12px;font-weight:800}
.akses li.tidak::before{content:"✕";background:#fde4e1;color:var(--no)}
.catatan-izin{margin:14px 0 0;padding:10px 12px;border-radius:10px;background:#f3f6fa;font-size:12px;color:var(--mu)}
.batal{display:block;margin-top:12px;text-align:center;font-weight:600;font-size:14px}
details.simulasi{border:1px dashed #d9b84a;background:#fffbea;border-radius:16px;padding:0}
details.simulasi summary{cursor:pointer;padding:14px 18px;font-weight:700;font-size:14px;color:#5b4300;list-style:none}
details.simulasi summary::-webkit-details-marker{display:none}
details.simulasi summary::after{content:"Atur";float:right;font-size:12px;padding:2px 10px;border-radius:999px;background:#f5e3a1}
details.simulasi[open] summary::after{content:"Tutup"}
details.simulasi .isi{padding:0 18px 18px}
details.simulasi .isi>p{margin:0;font-size:12px;color:#6b5a1f}
details.simulasi h3{margin:18px 0 0;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:#6b5a1f}
`;

const number = (name: string, label: string, value: string, hint = "") =>
  `<label for="${name}">${label}</label><input id="${name}" name="${name}" inputmode="numeric" value="${escapeHtml(value)}">${hint ? `<small>${hint}</small>` : ""}`;

const select = (
  name: string,
  label: string,
  value: string,
  options: ReadonlyArray<readonly [string, string]>,
) =>
  `<label for="${name}">${label}</label><select id="${name}" name="${name}">${options
    .map(
      ([id, text]) =>
        `<option value="${escapeHtml(id)}"${id === value ? " selected" : ""}>${escapeHtml(text)}</option>`,
    )
    .join("")}</select>`;

export function connectPage(input: {
  choice: Choice;
  returnTo: URL;
  personaData: (id: PersonaId) => PersonaData;
}): string {
  const { choice, returnTo } = input;
  const invoice = choice.product === "invoice";
  const bank = `Bank ${choice.bank}`;
  const { statement } = accountOf(choice, input.personaData);
  const monthly = (direction: "in" | "out") =>
    rupiah(Math.round(total(statement, direction) / monthsOf(statement)));
  const balance =
    statement.transactions.at(-1)?.balanceAfter ?? statement.openingBalance;
  const rows = statement.transactions
    .slice(-SHOWN_ROWS)
    .reverse()
    .map((tx) => {
      const cr = tx.direction === "in";
      return `<tr><td class="tgl">${escapeHtml(tanggal(tx.date))}</td><td class="ket"><b>${escapeHtml(tx.description)}</b><span>${escapeHtml(tx.counterpartyName)}</span></td><td class="uang"><span class="${cr ? "cr" : "db"}">${cr ? "+" : "−"}${rupiah(tx.amount)}</span><span class="jenis ${cr ? "cr" : "db"}">${cr ? "CR" : "DB"}</span></td><td class="uang saldo-kol">${rupiah(tx.balanceAfter)}</td></tr>`;
    })
    .join("");
  const fakturFields = invoice
    ? `<h3>Faktur yang dibagikan</h3>
${number("nilai", "Nilai faktur (Rp)", String(choice.nilai))}
${number("tempo", "Jatuh tempo berapa hari lagi", String(choice.tempo))}
${select("status", "Status faktur", choice.status, [
  ["BELUM_DIBAYAR", "Belum dibayar"],
  ["SUDAH_DIBAYAR", "Sudah dibayar"],
])}
<label for="pembeli">Nama pembeli</label><input id="pembeli" name="pembeli" value="${escapeHtml(choice.pembeli)}">
${select(
  "bayar",
  "Pembeli ini sudah berapa kali membayar",
  String(choice.bayar),
  [
    ["0", "Belum pernah"],
    ["1", "1 kali"],
    ["2", "2 kali"],
    ["3", "3 kali"],
  ],
)}`
    : "";
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(bank)} (tiruan) · Izin akses data</title>
<style>${BANK_CSS}${STYLE}</style>
</head>
<body>
${bankTop(bank, "Internet Banking", `<b>${escapeHtml(statement.accountHolderName)}</b><span class="gembok">Sesi aman</span>`)}
<main>
<ol class="langkah" aria-label="Langkah">
<li class="sudah"><span class="no">✓</span>Masuk</li>
<li class="kini" aria-current="step"><span class="no">2</span>Tinjau rekening</li>
<li><span class="no">3</span>Beri izin</li>
</ol>
<form method="post" action="/bank/connect" class="tata">
<input type="hidden" name="return" value="${escapeHtml(returnTo.toString())}">
<input type="hidden" name="product" value="${choice.product}">
<input type="hidden" name="bank" value="${escapeHtml(choice.bank)}">
<div class="kiri">
<section class="rek" aria-label="Rekening">
<div class="rek-atas"><span>Tabungan Usaha</span><span>${escapeHtml(bank)}</span></div>
<div class="rek-nama">${escapeHtml(statement.accountHolderName)}</div>
<div class="rek-no">${nomorRekening(statement.accountFingerprint)}</div>
<div class="rek-saldo">Saldo akhir<b>${rupiah(balance)}</b></div>
</section>
<div class="ringkas">
<div class="masuk"><span>Uang masuk per bulan</span><b>${monthly("in")}</b></div>
<div class="keluar"><span>Uang keluar per bulan</span><b>${monthly("out")}</b></div>
<div><span>Periode</span><b>${escapeHtml(tanggal(statement.periodStart))} – ${escapeHtml(tanggal(statement.periodEnd, true))}</b></div>
</div>
<section class="kartu" style="margin-top:16px">
<div class="mutasi-kepala"><h2>Mutasi rekening</h2><span class="mu kecil">Terbaru · ${statement.transactions.length} transaksi dalam 6 bulan</span></div>
<table>
<thead><tr><th>Tanggal</th><th>Keterangan</th><th class="uang">Mutasi</th><th class="uang saldo-kol">Saldo</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</section>
</div>
<div class="kanan">
<details class="simulasi">
<summary>Panel simulasi: atur isi rekening</summary>
<div class="isi">
<p>Hanya ada di bank tiruan ini, untuk mencoba hasil yang berbeda.</p>
${select(
  "kondisi",
  "Kondisi rekening",
  choice.kondisi,
  BANK_PROFILES.map((row) => [row.id, row.label] as const),
)}
${number("pemasukan", "Uang masuk per bulan (Rp)", choice.pemasukan ? String(choice.pemasukan) : "", "Kosongkan untuk memakai angka bawaan.")}
${select("qris", "Sudah berapa lama menerima pembayaran QRIS", choice.qris, [
  ["6", "6 bulan atau lebih"],
  ["3", "Baru 3 bulan"],
  ["0", "Tidak pakai QRIS"],
])}
${fakturFields}
<button type="submit" formmethod="get">Muat ulang data</button>
</div>
</details>
<section class="kartu izin" aria-labelledby="izin-judul">
<div class="peminta"><span class="app" aria-hidden="true">L</span><span><b id="izin-judul">Lokartha meminta izin</b><span>untuk membaca data rekening ini</span></span></div>
<ul class="akses">
<li>Mutasi rekening 6 bulan terakhir</li>
<li>Penjualan QRIS, bila ada</li>
<li>Riwayat pinjaman</li>
${invoice ? "<li>Faktur yang dipilih di panel simulasi</li>" : ""}
<li class="tidak">Kata sandi dan PIN-mu tidak ikut dibagikan</li>
<li class="tidak">Lokartha tidak bisa memindahkan uang</li>
</ul>
<p class="catatan-izin">Izin ini hanya untuk satu pengajuan dan berakhir dalam 10 menit bila tidak dipakai.</p>
<button type="submit" class="utama">Izinkan Lokartha mengambil data</button>
<a class="batal" href="${escapeHtml(returnTo.toString())}">Tolak dan kembali ke Lokartha</a>
</section>
</div>
</form>
<p class="kaki">${escapeHtml(bank)} di halaman ini adalah tiruan. Semua nama dan angka dibuat untuk demo.</p>
</main>
</body>
</html>`;
}
