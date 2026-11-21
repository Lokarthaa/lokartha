import { createHash, timingSafeEqual } from "node:crypto";
import { generatePersona, PERSONA_IDS, type PersonaId } from "@lokartha/shared";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import {
  DEFAULT_PORT,
  type DemoSourcesConfig,
  resolvePublicBaseUrl,
} from "./config";
import { homePage, loginPage } from "./pages";
import { DevProofRequest, signServiceProof, supportsMonth } from "./proofs";
import { createLoginLimiter } from "./rate-limit";
import { payloadFor, SERVICES, type ServiceDef } from "./services";
import { readSession, SESSION_TTL_MS, signSession } from "./session";

const SESSION_COOKIE = "tiruan_session";
const LOGIN_FAILURE_LIMIT = 10;
const LOGIN_WINDOW_MS = 60_000;
const UNKNOWN_IP = "unknown";
const MAX_BODY_BYTES = 4096;

const limitBody = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.json({ error: "PAYLOAD_TOO_LARGE" }, 413),
});

function isJson(c: Context): boolean {
  const type = c.req.header("content-type")?.split(";")[0]?.trim();
  return type?.toLowerCase() === "application/json";
}

export interface AppOptions {
  /** Resolves the client address used to rate-limit logins. */
  clientIp?: (c: Context) => string;
}

interface ConnectionServer {
  requestIP?: (request: Request) => { address: string } | null;
}

/** First `x-forwarded-for` entry, else the connection address. */
export function defaultClientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) {
    return forwarded;
  }
  const env = c.env as
    | (ConnectionServer & { server?: ConnectionServer })
    | undefined;
  const server = env?.server ?? env;
  return server?.requestIP?.(c.req.raw)?.address ?? UNKNOWN_IP;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function passwordMatches(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

function isPersonaId(value: string): value is PersonaId {
  return (PERSONA_IDS as readonly string[]).includes(value);
}

export function createApp(
  config: DemoSourcesConfig,
  options: AppOptions = {},
): Hono {
  const now = config.now ?? Date.now;
  const baseUrl = resolvePublicBaseUrl(config.publicBaseUrl, DEFAULT_PORT);
  const clientIp = options.clientIp ?? defaultClientIp;
  const limiter = createLoginLimiter({
    limit: LOGIN_FAILURE_LIMIT,
    windowMs: LOGIN_WINDOW_MS,
    now,
  });
  const personas = new Map<PersonaId, ReturnType<typeof generatePersona>>();
  const personaData = (id: PersonaId): ReturnType<typeof generatePersona> => {
    let data = personas.get(id);
    if (!data) {
      data = generatePersona(id, config.personaSeed);
      personas.set(id, data);
    }
    return data;
  };

  const app = new Hono({ strict: false });
  app.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  for (const service of SERVICES) {
    app.route(`/${service.prefix}`, serviceRoutes(service));
  }
  return app;

  function sessionPersona(
    c: Context,
    service: ServiceDef,
  ): PersonaId | undefined {
    const token = getCookie(c, SESSION_COOKIE);
    return token
      ? readSession(config.sessionSecret, token, service.prefix, now())
      : undefined;
  }

  function serviceRoutes(service: ServiceDef): Hono {
    const routes = new Hono({ strict: false });

    routes.get("/login", (c) => c.html(loginPage(service)));

    routes.post("/login", limitBody, async (c) => {
      const ip = clientIp(c);
      if (limiter.isBlocked(ip)) {
        c.header("Retry-After", String(limiter.retryAfterS(ip)));
        return c.html(
          loginPage(service, "Terlalu banyak percobaan. Coba lagi nanti."),
          429,
        );
      }
      const form = await c.req.parseBody().catch(() => undefined);
      const username = form?.username;
      const password = form?.password;
      if (typeof username !== "string" || typeof password !== "string") {
        return c.html(loginPage(service, "Permintaan tidak valid."), 400);
      }
      const passwordOk = passwordMatches(password, config.loginPassword);
      if (!passwordOk || !isPersonaId(username)) {
        limiter.recordFailure(ip);
        return c.html(loginPage(service, "Username atau password salah."), 401);
      }
      setCookie(
        c,
        SESSION_COOKIE,
        signSession(config.sessionSecret, {
          persona: username,
          svc: service.prefix,
          nowMs: now(),
        }),
        {
          httpOnly: true,
          sameSite: "Lax",
          secure: config.production,
          path: `/${service.prefix}`,
          maxAge: SESSION_TTL_MS / 1000,
        },
      );
      return c.redirect(`/${service.prefix}/`, 302);
    });

    routes.get("/", (c) => {
      const persona = sessionPersona(c, service);
      return persona
        ? c.html(homePage(service, persona))
        : c.redirect(`/${service.prefix}/login`, 302);
    });

    const serveData =
      (download: boolean) =>
      (c: Context): Response => {
        const persona = sessionPersona(c, service);
        if (!persona) {
          return c.json({ error: "UNAUTHENTICATED" }, 401);
        }
        const result = payloadFor(
          service.kind,
          personaData(persona),
          c.req.query("month"),
        );
        if (!result.ok) {
          return c.json({ error: result.error }, result.status);
        }
        if (download) {
          c.header(
            "Content-Disposition",
            `attachment; filename="${service.prefix}-${persona}.json"`,
          );
        }
        return c.json(result.payload);
      };

    // Check order: 401 (no session), 413 (over 4096 bytes), 415 (not JSON),
    // 400 (bad body or month), then the payload (404) and the signature.
    routes.post(
      "/api/dev-proof",
      async (c, next) => {
        return sessionPersona(c, service)
          ? await next()
          : c.json({ error: "UNAUTHENTICATED" }, 401);
      },
      limitBody,
      async (c) => {
        const persona = sessionPersona(c, service);
        if (!persona) {
          return c.json({ error: "UNAUTHENTICATED" }, 401);
        }
        if (!isJson(c)) {
          return c.json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
        }
        const body = await c.req.json().catch(() => undefined);
        const request = DevProofRequest.safeParse(body);
        if (!request.success) {
          return c.json({ error: "INVALID_REQUEST" }, 400);
        }
        const { month } = request.data;
        if (month !== undefined && !supportsMonth(service.kind)) {
          return c.json({ error: "MONTH_NOT_SUPPORTED" }, 400);
        }
        const result = payloadFor(service.kind, personaData(persona), month);
        if (!result.ok) {
          return c.json({ error: result.error }, result.status);
        }
        const proof = await signServiceProof({
          service,
          payload: result.payload,
          request: request.data,
          baseUrl,
          timestampS: Math.floor(now() / 1000),
          privateKey: config.signerKeys[service.kind],
        });
        return c.json(proof);
      },
    );

    for (const endpoint of service.endpoints) {
      routes.get(endpoint.path, serveData(endpoint.path.endsWith(".json")));
    }
    return routes;
  }
}
