import {
  addDays,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
} from "@lokartha/shared";
import { type Context, Hono } from "hono";

const BUYER = "PT Sinar Ritel Nusantara";
const BUYER_NPWP = "01.234.567.8-901.000";
const INVOICE_NUMBER = "010.000-26.00000001";
const AMOUNT = 80_000_000;
const TERM_DAYS = 60;

const STYLE = `
body{font-family:system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
.label{background:#fff3cd;border:1px solid #d4a017;padding:.5rem .75rem;font-weight:700;text-align:center}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}
th,td{border-bottom:1px solid #ddd;padding:.45rem .3rem;text-align:left;font-size:.95rem}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:#666}
.links a{margin-right:1rem}
`;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function personaOf(value: string | undefined): PersonaId {
  return (PERSONA_IDS as readonly string[]).includes(value ?? "")
    ? (value as PersonaId)
    : PERSONA_IDS[0];
}

function invoiceOf(data: PersonaData, nowMs: number) {
  const today = iso(nowMs);
  const issueDate = addDays(today, -35);
  return {
    seller: {
      name: data.statement.accountHolderName,
      npwp: "02.345.678.9-012.000",
    },
    buyer: { name: BUYER, npwp: BUYER_NPWP },
    number: INVOICE_NUMBER,
    issueDate,
    dueDate: addDays(issueDate, TERM_DAYS),
    amount: AMOUNT,
    currency: "IDR",
    status: "BELUM_DIBAYAR",
    description: "Pasokan sembako dan minuman bulanan",
  };
}

function mutationsOf(data: PersonaData, nowMs: number) {
  const today = iso(nowMs);
  const amount = (share: number) => Math.round((AMOUNT * share) / 100) * 10_000;
  return {
    accountHolderName: data.statement.accountHolderName,
    bankName: "Bank Tiruan",
    periodStart: addDays(today, -90),
    periodEnd: today,
    transactions: [
      {
        date: addDays(today, -72),
        direction: "in",
        amount: amount(18),
        counterpartyName: BUYER,
        description: `Pembayaran tagihan ${INVOICE_NUMBER} termin 1`,
      },
      {
        date: addDays(today, -41),
        direction: "in",
        amount: amount(16),
        counterpartyName: BUYER,
        description: "Pelunasan tagihan sebelumnya",
      },
      {
        date: addDays(today, -12),
        direction: "in",
        amount: amount(14),
        counterpartyName: BUYER,
        description: "Uang muka pesanan berikutnya",
      },
    ],
  };
}

function page(persona: PersonaId) {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>e-Faktur Tiruan · TIRUAN — data sintetis</title>
<style>${STYLE}</style>
</head>
<body>
<p class="label">TIRUAN — data sintetis, bukan portal pajak sungguhan</p>
<h1>e-Faktur Tiruan</h1>
<p>Halaman ini meniru portal tagihan dan mutasi rekening untuk demo. Penjual: <strong id="seller">memuat…</strong></p>
<p class="links">
<a href="/efaktur/api/invoice?persona=${escapeHtml(persona)}">Data tagihan (JSON)</a>
<a href="/efaktur/api/mutations?persona=${escapeHtml(persona)}">Mutasi rekening (JSON)</a>
</p>
<h2>Tagihan</h2>
<table>
<thead><tr><th>Nomor</th><th>Pembeli</th><th>Terbit</th><th>Jatuh tempo</th><th class="num">Nilai</th><th>Status</th></tr></thead>
<tbody id="invoice"><tr><td colspan="6" class="muted">Memuat…</td></tr></tbody>
</table>
<h2>Mutasi rekening</h2>
<table>
<thead><tr><th>Tanggal</th><th>Keterangan</th><th class="num">Masuk</th></tr></thead>
<tbody id="mutations"><tr><td colspan="3" class="muted">Memuat…</td></tr></tbody>
</table>
<script>
const persona = ${JSON.stringify(persona)};
async function load() {
  const invoice = await (await fetch("/efaktur/api/invoice?persona=" + encodeURIComponent(persona))).json();
  document.getElementById("seller").textContent = invoice.seller.name;
  document.getElementById("invoice").innerHTML =
    "<tr><td>" + invoice.number + "</td><td>" + invoice.buyer.name + "</td><td>" +
    invoice.issueDate + "</td><td>" + invoice.dueDate + "</td><td class='num'>" +
    "Rp" + invoice.amount.toLocaleString("id-ID") + "</td><td>Belum dibayar</td></tr>";
  const mutations = await (await fetch("/efaktur/api/mutations?persona=" + encodeURIComponent(persona))).json();
  document.getElementById("mutations").innerHTML = mutations.transactions.map((row) =>
    "<tr><td>" + row.date + "</td><td>" + row.description + "<br><span class='muted'>" +
    row.counterpartyName + "</span></td><td class='num'>Rp" + row.amount.toLocaleString("id-ID") +
    "</td></tr>").join("");
}
load();
</script>
</body>
</html>`;
}

export function efakturRoutes(deps: {
  personaData: (id: PersonaId) => PersonaData;
  now: () => number;
}): Hono {
  const routes = new Hono({ strict: false });
  const dataFor = (c: Context) =>
    deps.personaData(personaOf(c.req.query("persona")));
  routes.get("/", (c) => c.html(page(personaOf(c.req.query("persona")))));
  routes.get("/api/invoice", (c) => c.json(invoiceOf(dataFor(c), deps.now())));
  routes.get("/api/mutations", (c) =>
    c.json(mutationsOf(dataFor(c), deps.now())),
  );
  return routes;
}
