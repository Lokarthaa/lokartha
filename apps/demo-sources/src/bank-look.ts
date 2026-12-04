/**
 * The look of the mock bank: a plain internet-banking page with a top bar,
 * a card for the account, and a strip that always says the bank is not real.
 * No scripts and no outside files, so the strict page policy still holds.
 */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

export const BANK_CSS = `
:root{--b:#0c2d55;--b2:#1d5aa6;--ac:#f5b700;--bg:#eef2f7;--tx:#14243b;--mu:#5d6c81;--ln:#dfe5ee;--ok:#0f7a45;--no:#b42318}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.5;background:var(--bg);color:var(--tx)}
a{color:var(--b2)}
:focus-visible{outline:3px solid var(--ac);outline-offset:2px}
.sim{margin:0;padding:7px 16px;background:#fff3c4;color:#5b4300;font-size:12px;font-weight:700;text-align:center;letter-spacing:.02em;border-bottom:1px solid #ecd789}
.top{background:linear-gradient(100deg,var(--b),var(--b2));color:#fff}
.top-in{max-width:1040px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;gap:12px}
.logo{flex:none;width:40px;height:40px;border-radius:11px;background:#fff;color:var(--b);display:grid;place-items:center;font-weight:800;font-size:14px;letter-spacing:-.02em;box-shadow:inset 0 -3px 0 var(--ac)}
.brand b{display:block;font-size:17px;line-height:1.2}
.brand span{display:block;font-size:12px;opacity:.8}
.top-kanan{margin-left:auto;text-align:right;font-size:12px;opacity:.9}
.top-kanan b{display:block;font-size:13px}
.gembok{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;background:rgb(255 255 255 / .14);font-size:12px;font-weight:600}
.gembok::before{content:"";width:8px;height:8px;border-radius:50%;background:#4ade80}
main{max-width:1040px;margin:0 auto;padding:24px 20px 48px}
.kartu{background:#fff;border:1px solid var(--ln);border-radius:16px;padding:20px;box-shadow:0 1px 2px rgb(16 24 40 / .04)}
.kartu+.kartu{margin-top:16px}
h1{margin:0;font-size:22px;line-height:1.25}
h2{margin:0 0 12px;font-size:16px}
.mu{color:var(--mu)}
.kecil{font-size:13px}
label{display:block;margin:14px 0 6px;font-weight:600;font-size:13px}
input,select{width:100%;padding:11px 12px;border:1px solid #c9d2df;border-radius:10px;background:#fff;color:inherit;font:inherit}
input:focus,select:focus{border-color:var(--b2);outline:3px solid rgb(29 90 166 / .18);outline-offset:0}
small{display:block;margin-top:4px;color:var(--mu);font-size:12px}
button{display:block;width:100%;margin-top:16px;padding:13px 16px;border-radius:10px;border:1px solid var(--b2);background:#fff;color:var(--b2);font:inherit;font-weight:700;cursor:pointer}
button.utama{background:var(--b2);border-color:var(--b2);color:#fff}
button.utama:hover{background:var(--b)}
.error{margin:12px 0 0;padding:10px 12px;border-radius:10px;background:#fdecea;color:var(--no);font-weight:600;font-size:13px}
.kaki{margin-top:24px;text-align:center;font-size:12px;color:var(--mu)}
`;

/** Up to three capitals from a bank's name, for the square mark. */
export function monogram(name: string): string {
  const words = name
    .trim()
    .replace(/^Bank\s+/i, "")
    .split(/\s+/)
    .filter(Boolean);
  const mark =
    words.length > 1
      ? words.map((word) => word[0]).join("")
      : (words[0] ?? "B").slice(0, 3);
  return mark.slice(0, 3).toUpperCase();
}

/** The not-real strip and the bank's top bar. */
export function bankTop(
  bank: string,
  subtitle: string,
  right = '<span class="gembok">Koneksi aman</span>',
): string {
  return `<p class="sim">BANK TIRUAN untuk demo · data sintetis, bukan bank sungguhan</p>
<header class="top"><div class="top-in">
<span class="logo" aria-hidden="true">${escapeHtml(monogram(bank))}</span>
<span class="brand"><b>${escapeHtml(bank)}</b><span>${escapeHtml(subtitle)}</span></span>
<span class="top-kanan">${right}</span>
</div></header>`;
}
