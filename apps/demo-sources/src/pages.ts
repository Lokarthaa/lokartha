import type { PersonaId } from "@lokartha/shared";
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

export function loginPage(service: ServiceDef, error?: string): string {
  const notice = error
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : "";
  return layout(
    service,
    `<p>${escapeHtml(service.description)} Masuk dengan id persona sebagai username dan password demo.</p>
${notice}
<form method="post" action="/${service.prefix}/login">
<label for="username">Username (id persona)</label>
<input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Masuk</button>
</form>`,
  );
}

export function homePage(service: ServiceDef, persona: PersonaId): string {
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
</ul>`,
  );
}
