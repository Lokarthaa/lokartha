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

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
const rupiah = (value: number): string => `Rp${value.toLocaleString("id-ID")}`;

const STYLE = `
*{box-sizing:border-box}
body{font-family:system-ui,sans-serif;max-width:34rem;margin:0 auto;padding:1rem;color:#14211c;background:#f4f2ec}
header{padding:1rem 1.25rem;border-radius:.75rem;background:#0b3d2e;color:#fff}
header strong{display:block;font-size:1.15rem}
header span{font-size:.8rem;opacity:.85}
section{margin-top:1rem;padding:1rem 1.25rem;border:1px solid #dcd8cd;border-radius:.75rem;background:#fff}
h2{margin:0 0 .5rem;font-size:1rem}
label{display:block;margin:.75rem 0 .25rem;font-weight:600;font-size:.9rem}
input,select{width:100%;padding:.6rem;border:1px solid #c6c1b3;border-radius:.5rem;font:inherit}
small{color:#5a665f}
dl{display:grid;grid-template-columns:auto 1fr;gap:.35rem 1rem;margin:0}
dt{color:#5a665f}dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
table{width:100%;border-collapse:collapse;font-size:.82rem}
td{padding:.35rem 0;border-bottom:1px solid #eee9de;vertical-align:top}
td:last-child{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
button{width:100%;margin-top:.75rem;padding:.75rem;border-radius:.5rem;border:1px solid #0b3d2e;background:#fff;color:#0b3d2e;font:inherit;font-weight:600;cursor:pointer}
button.primary{background:#0b3d2e;color:#fff}
.back{display:block;margin:1rem 0;text-align:center;color:#0b3d2e}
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
  const { statement } = accountOf(choice, input.personaData);
  const monthly = (direction: "in" | "out") =>
    rupiah(Math.round(total(statement, direction) / monthsOf(statement)));
  const balance =
    statement.transactions.at(-1)?.balanceAfter ?? statement.openingBalance;
  const rows = statement.transactions
    .slice(-SHOWN_ROWS)
    .reverse()
    .map(
      (tx) =>
        `<tr><td>${tx.date}<br><small>${escapeHtml(tx.description)}</small></td><td>${tx.direction === "in" ? "+" : "−"}${rupiah(tx.amount)}</td></tr>`,
    )
    .join("");
  const invoice =
    choice.product === "invoice"
      ? `<section><h2>Faktur yang dibagikan</h2>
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
)}
</section>`
      : "";
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bank ${escapeHtml(choice.bank)} (tiruan)</title>
<style>${STYLE}</style>
</head>
<body>
<header><strong>Bank ${escapeHtml(choice.bank)} (tiruan)</strong><span>Data contoh. Bukan bank sungguhan.</span></header>
<form method="post" action="/bank/connect">
<input type="hidden" name="return" value="${escapeHtml(returnTo.toString())}">
<input type="hidden" name="product" value="${choice.product}">
<input type="hidden" name="bank" value="${escapeHtml(choice.bank)}">
<section><h2>Isi rekening</h2>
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
<button type="submit" formmethod="get">Muat ulang data</button>
</section>
<section><h2>${escapeHtml(statement.accountHolderName)}</h2>
<dl>
<dt>Saldo akhir</dt><dd>${rupiah(balance)}</dd>
<dt>Uang masuk per bulan</dt><dd>${monthly("in")}</dd>
<dt>Uang keluar per bulan</dt><dd>${monthly("out")}</dd>
<dt>Periode</dt><dd>${statement.periodStart} sampai ${statement.periodEnd}</dd>
<dt>Transaksi</dt><dd>${statement.transactions.length}</dd>
</dl>
</section>
<section><h2>Transaksi terbaru</h2><table>${rows}</table></section>
${invoice}
<section><h2>Lokartha meminta izin</h2>
<small>Yang dibagikan: mutasi rekening 6 bulan, penjualan QRIS bila ada, riwayat pinjaman${choice.product === "invoice" ? ", dan faktur di atas" : ""}. Kata sandimu tidak ikut.</small>
<button type="submit" class="primary">Izinkan Lokartha mengambil data</button>
</section>
</form>
<a class="back" href="${escapeHtml(returnTo.toString())}">Batal, kembali ke Lokartha</a>
</body>
</html>`;
}
