import { callApi } from "@lokartha/server/next";
import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";

const SOURCES_URL = process.env.DEMO_SOURCES_URL;
const SOURCES_PASSWORD = process.env.DEMO_SOURCES_LOGIN_PASSWORD;
const TIMEOUT_MS = 10_000;
/** Where the browser reaches the mock bank, when it differs from the server's way in. */
const PUBLIC_URL = process.env.DEMO_SOURCES_PUBLIC_URL ?? SOURCES_URL;

const trimmed = (url: string) => url.replace(/\/+$/, "");

/** Demo-source service prefix to the source kind its proof carries. */
const SERVICES = {
  bank: "bank",
  qris: "qris",
  hr: "payroll",
  ideb: "ideb",
} as const;
type Service = keyof typeof SERVICES;

interface ApplicationView {
  id: string;
  applicationRef: string;
  koperasiId: string;
}

interface MeView {
  memberships: Array<{ koperasiId: string; applicantRef: string | null }>;
}

interface Binding {
  applicationRef: string;
  applicantRef: string;
}

/** A koperasi application's references, readable by its own borrower only. */
async function applicationBinding(
  token: string,
  applicationId: string,
): Promise<Binding | null> {
  const [application, me] = await Promise.all([
    apiGet<ApplicationView>(
      token,
      `/applications/${encodeURIComponent(applicationId)}`,
    ),
    apiGet<MeView>(token, "/me"),
  ]);
  const membership = me?.memberships.find(
    (row) => row.koperasiId === application?.koperasiId,
  );
  if (!application || !membership?.applicantRef) return null;
  return {
    applicationRef: application.applicationRef,
    applicantRef: membership.applicantRef,
  };
}

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function isService(value: unknown): value is Service {
  return typeof value === "string" && Object.hasOwn(SERVICES, value);
}

function isPersona(value: unknown): value is PersonaId {
  return (
    typeof value === "string" &&
    (PERSONA_IDS as readonly string[]).includes(value)
  );
}

async function apiGet<T>(token: string, path: string): Promise<T | null> {
  const response = await callApi(token, path);
  return response.ok ? ((await response.json()) as T) : null;
}

/**
 * Starts a bank connection: sends the browser to the mock bank, which asks the
 * owner to log in and allow it, then returns to `return` with a code.
 */
export function GET(request: Request): Response {
  if (!PUBLIC_URL) return fail(500, "DEMO_NOT_CONFIGURED");
  const query = new URL(request.url).searchParams;
  const asked = {
    bank: query.get("bank"),
    product: query.get("product"),
    return: query.get("return"),
  };
  if (!asked.bank || !asked.product || !asked.return) {
    return fail(400, "INVALID_REQUEST");
  }
  const target = new URL(`${trimmed(PUBLIC_URL)}/bank/connect`);
  for (const [name, value] of Object.entries(asked)) {
    target.searchParams.set(name, value as string);
  }
  // The mock bank checks where it may send the browser back.
  return Response.redirect(target, 302);
}

/** Collects the proofs a bank connection allowed, bound to the caller's request. */
async function connected(
  token: string,
  directLoanId: string,
  code: string,
): Promise<Response> {
  const binding = await apiGet<Binding>(
    token,
    `/direct-loans/${encodeURIComponent(directLoanId)}/demo/binding`,
  );
  if (!binding) return fail(404, "NOT_FOUND");
  const response = await fetch(
    `${trimmed(SOURCES_URL as string)}/bank/api/connected-proofs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, ...binding }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (response.status === 401) return fail(409, "BANK_CODE_EXPIRED");
  if (!response.ok) return fail(502, "DEMO_PROOF_FAILED");
  return Response.json(await response.json());
}

/**
 * Signs a demo-source proof server-side: the browser cannot read the mock
 * services (their session cookie is httpOnly and scoped), and the shared demo
 * password must stay on the server. The application reference and the
 * applicant reference are read from the API, in-process, with the caller's own
 * token, so a caller cannot bind a proof to someone else's application.
 */
export async function POST(request: Request): Promise<Response> {
  if (!SOURCES_URL || !SOURCES_PASSWORD) {
    return fail(500, "DEMO_NOT_CONFIGURED");
  }
  const token = /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) return fail(401, "UNAUTHENTICATED");

  let body: {
    applicationId?: unknown;
    directLoanId?: unknown;
    service?: unknown;
    persona?: unknown;
    code?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return fail(400, "INVALID_REQUEST");
  }
  const { applicationId, directLoanId, service, persona, code } = body;
  if (typeof code === "string") {
    return typeof directLoanId === "string"
      ? connected(token, directLoanId, code)
      : fail(400, "INVALID_REQUEST");
  }
  if (
    (typeof applicationId === "string") ===
      (typeof directLoanId === "string") ||
    !isService(service) ||
    !isPersona(persona)
  ) {
    return fail(400, "INVALID_REQUEST");
  }

  // The API verifies the token: an invalid one reads nothing.
  const binding: Binding | null =
    typeof directLoanId === "string"
      ? await apiGet<Binding>(
          token,
          `/direct-loans/${encodeURIComponent(directLoanId)}/demo/binding`,
        )
      : await applicationBinding(token, applicationId as string);
  if (!binding) return fail(404, "NOT_FOUND");

  const base = SOURCES_URL.replace(/\/+$/, "");
  const login = await fetch(`${base}/${service}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: persona,
      password: SOURCES_PASSWORD,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .find((value) => value?.startsWith("tiruan_session="));
  if (!cookie) return fail(502, "DEMO_LOGIN_FAILED");

  const proof = await fetch(`${base}/${service}/api/dev-proof`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(binding),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!proof.ok) return fail(proof.status, "DEMO_PROOF_FAILED");
  return Response.json(await proof.json());
}
