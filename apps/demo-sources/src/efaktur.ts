import {
  addDays,
  type InvoiceEvidence,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
  sampleInvoice,
} from "@lokartha/shared";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { readSession, SESSION_TTL_MS, signSession } from "./session";

const COOKIE = "efaktur_session";

const STYLE = `
body{font-family:system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
.label{background:#fff3cd;border:1px solid #d4a017;padding:.5rem .75rem;font-weight:700;text-align:center}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}
th,td{border-bottom:1px solid #ddd;padding:.45rem .3rem;text-align:left;font-size:.95rem}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:#666}
.links a{margin-right:1rem}
.error{color:#a40000}
.masuk{display:grid;gap:.4rem;max-width:20rem}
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

function invoiceOf(data: PersonaData, persona: PersonaId, nowMs: number) {
  return sampleInvoice({
    sample: "faktur_lancar",
    sellerName: data.statement.accountHolderName,
    today: iso(nowMs),
    serial: persona,
  });
}

function mutationsOf(data: PersonaData, persona: PersonaId, nowMs: number) {
  const today = iso(nowMs);
  const invoice = invoiceOf(data, persona, nowMs);
  return {
    accountHolderName: data.statement.accountHolderName,
    bankName: "Bank Tiruan",
    periodStart: addDays(today, -90),
    periodEnd: today,
    transactions: invoice.buyerPayments.map((payment) => ({
      date: payment.date,
      direction: "in",
      amount: payment.amount,
      counterpartyName: invoice.buyer.name,
      description: "Pembayaran tagihan",
    })),
  };
}

const rupiah = (value: number): string => `Rp${value.toLocaleString("id-ID")}`;

const LABEL =
  '<p class="label">TIRUAN — data sintetis, bukan portal pajak sungguhan</p>';

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · e-Faktur Tiruan · TIRUAN — data sintetis</title>
<style>${STYLE}</style>
</head>
<body>
${LABEL}
<h1>e-Faktur Tiruan</h1>
${body}
</body>
</html>`;
}

function loginPage(error?: string, anyLogin = false): string {
  return shell(
    "Masuk",
    `<p>Masuk untuk melihat faktur keluaran usahamu. ${
      anyLogin
        ? "Demo: masukkan username dan password apa saja."
        : "Masuk dengan id persona sebagai username dan password demo."
    }</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/efaktur/login" class="masuk">
<label for="username">Username</label>
<input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Masuk</button>
</form>`,
  );
}

/** The signed-in seller's invoices, rendered here: the site runs no scripts. */
function homePage(invoice: InvoiceEvidence): string {
  const paid = invoice.buyerPayments
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.date)}</td><td>${escapeHtml(invoice.buyer.name)}</td><td class="num">${rupiah(row.amount)}</td></tr>`,
    )
    .join("");
  return shell(
    "Faktur keluaran",
    `<p>Penjual: <strong>${escapeHtml(invoice.seller.name)}</strong> · NPWP ${escapeHtml(invoice.seller.npwp)}</p>
<h2>Faktur keluaran</h2>
<table>
<thead><tr><th>Nomor</th><th>Pembeli</th><th>Terbit</th><th>Jatuh tempo</th><th class="num">Nilai</th><th>Status</th></tr></thead>
<tbody><tr><td>${escapeHtml(invoice.number)}</td><td>${escapeHtml(invoice.buyer.name)}</td><td>${escapeHtml(invoice.issueDate)}</td><td>${escapeHtml(invoice.dueDate)}</td><td class="num">${rupiah(invoice.amount)}</td><td>${invoice.status === "SUDAH_DIBAYAR" ? "Sudah dibayar" : "Belum dibayar"}</td></tr></tbody>
</table>
<p class="links"><a href="/efaktur/api/faktur">Data faktur (JSON)</a></p>
<h2>Pembayaran sebelumnya dari pembeli ini</h2>
<table>
<thead><tr><th>Tanggal</th><th>Pembeli</th><th class="num">Masuk</th></tr></thead>
<tbody>${paid || '<tr><td colspan="3" class="muted">Belum ada</td></tr>'}</tbody>
</table>
<form method="post" action="/efaktur/logout"><button type="submit">Keluar</button></form>`,
  );
}

export function efakturRoutes(deps: {
  personaData: (id: PersonaId) => PersonaData;
  now: () => number;
  /** The persona a username and password sign in as, or undefined. */
  login: (username: string, password: string) => PersonaId | undefined;
  sessionSecret: string;
  anyLogin: boolean;
  production: boolean;
}): Hono {
  const routes = new Hono({ strict: false });
  const personaFor = (c: Context) => personaOf(c.req.query("persona"));
  const signedIn = (c: Context): PersonaId | undefined => {
    const token = getCookie(c, COOKIE);
    return token
      ? readSession(deps.sessionSecret, token, "efaktur", deps.now())
      : undefined;
  };

  routes.get("/login", (c) => c.html(loginPage(undefined, deps.anyLogin)));
  routes.post("/login", async (c) => {
    const form = await c.req.parseBody().catch(() => undefined);
    const username = form?.username;
    const password = form?.password;
    const persona =
      typeof username === "string" && typeof password === "string"
        ? deps.login(username, password)
        : undefined;
    if (!persona) {
      return c.html(
        loginPage("Username atau password salah.", deps.anyLogin),
        401,
      );
    }
    setCookie(
      c,
      COOKIE,
      signSession(deps.sessionSecret, {
        persona,
        svc: "efaktur",
        nowMs: deps.now(),
      }),
      {
        httpOnly: true,
        sameSite: "Lax",
        secure: deps.production,
        path: "/efaktur",
        maxAge: SESSION_TTL_MS / 1000,
      },
    );
    return c.redirect("/efaktur/", 302);
  });
  routes.post("/logout", (c) => {
    deleteCookie(c, COOKIE, { path: "/efaktur" });
    return c.redirect("/efaktur/login", 302);
  });
  routes.get("/", (c) => {
    const persona = signedIn(c);
    if (!persona) return c.redirect("/efaktur/login", 302);
    return c.html(
      homePage(invoiceOf(deps.personaData(persona), persona, deps.now())),
    );
  });
  /**
   * The signed-in seller's invoice: what the Reclaim Builder e-Faktur
   * provider reads, extracted whole as `data`.
   */
  routes.get("/api/faktur", (c) => {
    const persona = signedIn(c);
    if (!persona) return c.json({ error: "UNAUTHENTICATED" }, 401);
    return c.json(invoiceOf(deps.personaData(persona), persona, deps.now()));
  });
  // Public samples by persona, for previews and tests.
  routes.get("/api/invoice", (c) => {
    const persona = personaFor(c);
    return c.json(invoiceOf(deps.personaData(persona), persona, deps.now()));
  });
  routes.get("/api/mutations", (c) => {
    const persona = personaFor(c);
    return c.json(mutationsOf(deps.personaData(persona), persona, deps.now()));
  });
  return routes;
}
