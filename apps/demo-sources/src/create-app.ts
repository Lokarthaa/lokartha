import { createHash, timingSafeEqual } from "node:crypto";
import {
  generatePersona,
  PERSONA_IDS,
  type PersonaId,
  sixMonthHistory,
} from "@lokartha/shared";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import {
  DEFAULT_PORT,
  type DemoSourcesConfig,
  resolvePublicBaseUrl,
} from "./config";
import {
  allowedReturn,
  Choice,
  ConnectedRequest,
  connectedProofs,
  connectPage,
  readCode,
  signCode,
} from "./connect";
import { efakturRoutes } from "./efaktur";
import { bankStatementPage, homePage, indexPage, loginPage } from "./pages";
import { DevProofRequest, signServiceProof, supportsMonth } from "./proofs";
import { createLoginLimiter } from "./rate-limit";
import { rollPersona } from "./roll";
import { payloadFor, SERVICES, type ServiceDef } from "./services";
import {
  readSession,
  readShareLink,
  SESSION_TTL_MS,
  signSession,
  signShareLink,
} from "./session";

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

/** No scripts; forms stay here, plus the one origin a connection returns to. */
const policy = (returnOrigin?: string): string =>
  `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${returnOrigin ? ` ${returnOrigin}` : ""}; frame-ancestors 'none'`;

/** The only places a login may continue to. */
const nextPage = (value: unknown): string | undefined =>
  typeof value === "string" && value.startsWith("/bank/connect?")
    ? value
    : undefined;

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
  const personas = new Map<string, ReturnType<typeof generatePersona>>();
  const personaData = (
    id: PersonaId,
    seed = config.personaSeed,
  ): ReturnType<typeof generatePersona> => {
    const key = `${id}:${seed}`;
    let data = personas.get(key);
    if (!data) {
      data = generatePersona(id, seed);
      personas.set(key, data);
    }
    if (!config.rollToToday) return data;
    const today = new Date(now()).toISOString().slice(0, 10);
    return rollPersona(data, today);
  };

  /** What the sources serve: six months of history when configured, as a lender needs. */
  const shown = (data: ReturnType<typeof generatePersona>) =>
    config.sixMonths ? sixMonthHistory(data) : data;

  const app = new Hono({ strict: false });
  app.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    // The connection page names the app its form may lead back to.
    if (!c.res.headers.has("Content-Security-Policy")) {
      c.header("Content-Security-Policy", policy());
    }
  });

  app.get("/", (c) => c.html(indexPage(SERVICES)));
  for (const service of SERVICES) {
    app.route(`/${service.prefix}`, serviceRoutes(service));
  }
  app.route(
    "/efaktur",
    efakturRoutes({
      personaData,
      now,
      // The same username signs in as the same shop as on the bank.
      login: (username, password) => {
        const anyLogin = config.anyLogin === true;
        if (!anyLogin && !passwordMatches(password, config.loginPassword)) {
          return undefined;
        }
        if (isPersonaId(username)) return username;
        return anyLogin && username.trim().length > 0
          ? personaFrom(username)
          : undefined;
      },
      sessionSecret: config.sessionSecret,
      anyLogin: config.anyLogin === true,
      production: config.production,
    }),
  );
  return app;

  function variantOf(
    value: string | undefined,
    fallback: PersonaId,
  ): PersonaId {
    return value !== undefined && isPersonaId(value) ? value : fallback;
  }

  function seedOf(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const seed = Number(value);
    return Number.isSafeInteger(seed) && seed >= 0 ? seed : undefined;
  }

  function personaFrom(username: string): PersonaId {
    let hash = 7;
    for (const char of username.trim().toLowerCase()) {
      hash = (hash * 31 + char.charCodeAt(0)) % 1_000_003;
    }
    return PERSONA_IDS[hash % PERSONA_IDS.length] ?? PERSONA_IDS[0];
  }

  function sessionPersona(
    c: Context,
    service: ServiceDef,
  ): PersonaId | undefined {
    const token = getCookie(c, SESSION_COOKIE);
    return token
      ? readSession(config.sessionSecret, token, service.prefix, now())
      : undefined;
  }

  /** Connecting the account to the app: see `connect.ts`. */
  function connectionRoutes(routes: Hono, service: ServiceDef): void {
    routes.get("/connect", (c) => {
      const query = c.req.query();
      const returnTo = allowedReturn(query.return, config);
      const choice = Choice.safeParse(query);
      if (!returnTo || !choice.success) {
        return c.text("Permintaan tidak valid.", 400);
      }
      if (!sessionPersona(c, service)) {
        const { pathname, search } = new URL(c.req.url);
        const next = new URLSearchParams({ next: `${pathname}${search}` });
        return c.redirect(`/bank/login?${next}`, 302);
      }
      c.header("Content-Security-Policy", policy(returnTo.origin));
      return c.html(
        connectPage({ choice: choice.data, returnTo, personaData }),
      );
    });

    routes.post("/connect", limitBody, async (c) => {
      if (!sessionPersona(c, service)) {
        return c.json({ error: "UNAUTHENTICATED" }, 401);
      }
      const form = await c.req.parseBody().catch(() => undefined);
      const returnTo = allowedReturn(String(form?.return ?? ""), config);
      const choice = Choice.safeParse(form);
      if (!returnTo || !choice.success) {
        return c.text("Permintaan tidak valid.", 400);
      }
      returnTo.searchParams.set(
        "bank_code",
        signCode(config.sessionSecret, choice.data, now()),
      );
      // Chrome applies form-action to the redirect too.
      c.header("Content-Security-Policy", policy(returnTo.origin));
      return c.redirect(returnTo.toString(), 303);
    });

    // Server to server: the code the owner brought back is the permission.
    routes.post("/api/connected-proofs", limitBody, async (c) => {
      if (!isJson(c)) return c.json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
      const request = ConnectedRequest.safeParse(
        await c.req.json().catch(() => undefined),
      );
      if (!request.success) return c.json({ error: "INVALID_REQUEST" }, 400);
      const { code, ...binding } = request.data;
      const choice = readCode(config.sessionSecret, code, now());
      if (!choice) return c.json({ error: "UNAUTHENTICATED" }, 401);
      return c.json(
        await connectedProofs({
          choice,
          binding,
          personaData,
          config,
          baseUrl,
          nowMs: now(),
        }),
      );
    });
  }

  function serviceRoutes(service: ServiceDef): Hono {
    const routes = new Hono({ strict: false });

    routes.get("/login", (c) =>
      c.html(
        loginPage(
          service,
          undefined,
          config.anyLogin === true,
          nextPage(c.req.query("next")),
        ),
      ),
    );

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
      const next = nextPage(form?.next);
      if (typeof username !== "string" || typeof password !== "string") {
        return c.html(
          loginPage(
            service,
            "Permintaan tidak valid.",
            config.anyLogin === true,
            next,
          ),
          400,
        );
      }
      const anyLogin = config.anyLogin === true;
      const passwordOk =
        anyLogin || passwordMatches(password, config.loginPassword);
      const known = isPersonaId(username);
      if (!passwordOk || !(anyLogin ? username.trim().length > 0 : known)) {
        limiter.recordFailure(ip);
        return c.html(
          loginPage(
            service,
            "Username atau password salah.",
            config.anyLogin === true,
            next,
          ),
          401,
        );
      }
      const persona = known ? username : personaFrom(username);
      setCookie(
        c,
        SESSION_COOKIE,
        signSession(config.sessionSecret, {
          persona,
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
      return c.redirect(next ?? `/${service.prefix}/`, 302);
    });

    routes.get("/", (c) => {
      const persona = sessionPersona(c, service);
      if (!persona) return c.redirect(`/${service.prefix}/login`, 302);
      const variant = variantOf(c.req.query("variant"), persona);
      const seed = seedOf(c.req.query("seed")) ?? config.personaSeed;
      const dataPath = service.endpoints[0]?.path;
      // Every source hands out a link its owner can paste into Lokartha, as
      // long as it has data for them (a shop owner may have no pay slips).
      const hasData = payloadFor(
        service.kind,
        shown(personaData(variant, seed)),
        undefined,
      ).ok;
      const shareUrl =
        dataPath && hasData
          ? `${config.publicBaseUrl ?? new URL(c.req.url).origin}/${service.prefix}${dataPath}?${new URLSearchParams(
              {
                variant,
                seed: String(seed),
                t: signShareLink(config.sessionSecret, {
                  persona,
                  svc: service.prefix,
                  nowMs: now(),
                }),
              },
            )}`
          : undefined;
      return service.kind === "bank"
        ? c.html(
            bankStatementPage(
              service,
              variant,
              shown(personaData(variant, seed)).statement,
              { seed, anyLogin: config.anyLogin === true, shareUrl },
            ),
          )
        : c.html(homePage(service, persona, shareUrl));
    });

    const serveData =
      (download: boolean) =>
      (c: Context): Response => {
        const token = c.req.query("t");
        const persona =
          sessionPersona(c, service) ??
          (token
            ? readShareLink(config.sessionSecret, token, service.prefix, now())
            : undefined);
        if (!persona) {
          return c.json({ error: "UNAUTHENTICATED" }, 401);
        }
        const variant = variantOf(c.req.query("variant"), persona);
        const seed = seedOf(c.req.query("seed")) ?? config.personaSeed;
        const result = payloadFor(
          service.kind,
          shown(personaData(variant, seed)),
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

    if (service.kind === "bank") connectionRoutes(routes, service);

    for (const endpoint of service.endpoints) {
      routes.get(endpoint.path, serveData(endpoint.path.endsWith(".json")));
    }
    return routes;
  }
}
