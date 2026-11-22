import { callApi } from "@lokartha/server/next";
import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";

const SOURCES_URL = process.env.DEMO_SOURCES_URL;
const SOURCES_PASSWORD = process.env.DEMO_SOURCES_LOGIN_PASSWORD;
const TIMEOUT_MS = 10_000;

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

  let body: { applicationId?: unknown; service?: unknown; persona?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail(400, "INVALID_REQUEST");
  }
  const { applicationId, service, persona } = body;
  if (
    typeof applicationId !== "string" ||
    !isService(service) ||
    !isPersona(persona)
  ) {
    return fail(400, "INVALID_REQUEST");
  }

  // The API verifies the token: an invalid one reads nothing.
  const [application, me] = await Promise.all([
    apiGet<ApplicationView>(
      token,
      `/applications/${encodeURIComponent(applicationId)}`,
    ),
    apiGet<MeView>(token, "/me"),
  ]);
  if (!application) return fail(404, "NOT_FOUND");
  const membership = me?.memberships.find(
    (row) => row.koperasiId === application.koperasiId,
  );
  if (!membership?.applicantRef) return fail(403, "FORBIDDEN");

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
    body: JSON.stringify({
      applicationRef: application.applicationRef,
      applicantRef: membership.applicantRef,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!proof.ok) return fail(proof.status, "DEMO_PROOF_FAILED");
  return Response.json(await proof.json());
}
