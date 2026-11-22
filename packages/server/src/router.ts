import type { AppEnv } from "./auth/context";

/**
 * A small request router with the subset of Hono's surface the routes use, so
 * every endpoint is a plain `(Request) => Response` that a Next.js route
 * handler can serve. Matching follows registration order: global middleware
 * and route handlers run as one chain, like Hono's.
 */

export type Next = () => Promise<void>;
export type Middleware<E extends AppEnv = AppEnv> = (
  c: Context<E>,
  next: Next,
) => Promise<Response | undefined> | Response | undefined;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "ALL";

export interface RouteEntry {
  method: Method;
  path: string;
  handler: Middleware;
}

/** The request side of a context. `body` is read once and cached. */
class RequestReader {
  #bytes: Uint8Array | undefined;

  constructor(
    readonly raw: Request,
    readonly url: URL,
    private readonly params: Record<string, string>,
  ) {}

  get method(): string {
    return this.raw.method;
  }

  get path(): string {
    return this.url.pathname;
  }

  param(name: string): string {
    return this.params[name] ?? "";
  }

  query(name: string): string | undefined {
    return this.url.searchParams.get(name) ?? undefined;
  }

  header(name: string): string | undefined {
    return this.raw.headers.get(name) ?? undefined;
  }

  async bytes(): Promise<Uint8Array> {
    this.#bytes ??= new Uint8Array(await this.raw.arrayBuffer());
    return this.#bytes;
  }

  async json(): Promise<unknown> {
    return JSON.parse(new TextDecoder().decode(await this.bytes()));
  }

  /** Form fields of a multipart or urlencoded body; a repeated field keeps its last value. */
  async parseBody(): Promise<Record<string, string | File>> {
    const type = this.header("content-type") ?? "";
    if (
      !type.startsWith("multipart/form-data") &&
      !type.startsWith("application/x-www-form-urlencoded")
    ) {
      return {};
    }
    const copy = new Request(this.url, {
      method: "POST",
      headers: { "content-type": type },
      body: (await this.bytes()) as BodyInit,
    });
    const form = await copy.formData();
    const out: Record<string, string | File> = {};
    for (const [key, value] of form.entries()) out[key] = value;
    return out;
  }
}

export class Context<E extends AppEnv = AppEnv> {
  readonly var = {} as E["Variables"];
  res: Response | undefined;
  readonly req: RequestReader;
  readonly #headers = new Headers();

  constructor(raw: Request, url: URL, params: Record<string, string>) {
    this.req = new RequestReader(raw, url, params);
  }

  set<K extends keyof E["Variables"]>(key: K, value: E["Variables"][K]): void {
    this.var[key] = value;
  }

  /** Sets a response header: on the response when there is one, else on the next one made. */
  header(name: string, value: string): void {
    if (this.res) this.res.headers.set(name, value);
    else this.#headers.set(name, value);
  }

  json(body: unknown, status = 200): Response {
    return Response.json(body, { status, headers: this.#headers });
  }

  text(body: string, status = 200): Response {
    return new Response(body, { status, headers: this.#headers });
  }
}

function matchPath(
  pattern: string,
  path: string,
): Record<string, string> | null {
  if (pattern === "*") return {};
  const want = pattern.split("/").filter(Boolean);
  const got = path.split("/").filter(Boolean);
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i += 1) {
    const segment = want[i] as string;
    const value = got[i] as string;
    if (segment.startsWith(":")) {
      try {
        params[segment.slice(1)] = decodeURIComponent(value);
      } catch {
        return null;
      }
    } else if (segment !== value) {
      return null;
    }
  }
  return params;
}

function join(prefix: string, path: string): string {
  if (path === "*") return "*";
  const joined = `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
  return joined === "" ? "/" : joined.replace(/\/+$/, "") || "/";
}

/** A list of routes. Chain calls the way Hono routes are written. */
export class Router<E extends AppEnv = AppEnv> {
  readonly routes: RouteEntry[] = [];

  #add(method: Method, path: string, handlers: Middleware<E>[]): this {
    for (const handler of handlers) {
      this.routes.push({ method, path, handler: handler as Middleware });
    }
    return this;
  }

  get(path: string, ...handlers: Middleware<E>[]): this {
    return this.#add("GET", path, handlers);
  }

  post(path: string, ...handlers: Middleware<E>[]): this {
    return this.#add("POST", path, handlers);
  }

  put(path: string, ...handlers: Middleware<E>[]): this {
    return this.#add("PUT", path, handlers);
  }

  delete(path: string, ...handlers: Middleware<E>[]): this {
    return this.#add("DELETE", path, handlers);
  }

  /** Middleware for every request (`use(fn)`) or for a path pattern. */
  use(
    pathOrHandler: string | Middleware<E>,
    ...handlers: Middleware<E>[]
  ): this {
    if (typeof pathOrHandler === "string") {
      return this.#add("ALL", pathOrHandler, handlers);
    }
    return this.#add("ALL", "*", [pathOrHandler, ...handlers]);
  }

  /** Mounts another router's routes under `prefix`. */
  route(prefix: string, other: Router<E>): this {
    for (const entry of other.routes) {
      this.routes.push({ ...entry, path: join(prefix, entry.path) });
    }
    return this;
  }
}

/** A router that answers requests. */
export class App<E extends AppEnv = AppEnv> extends Router<E> {
  #notFound: (c: Context<E>) => Response = (c) =>
    c.json({ error: "NOT_FOUND" }, 404);
  #onError: (error: Error, c: Context<E>) => Response = (_error, c) =>
    c.json({ error: "INTERNAL" }, 500);

  notFound(handler: (c: Context<E>) => Response): this {
    this.#notFound = handler;
    return this;
  }

  onError(handler: (error: Error, c: Context<E>) => Response): this {
    this.#onError = handler;
    return this;
  }

  /** The route patterns with a handler (not only middleware), per method. */
  endpoints(): { method: string; path: string }[] {
    const seen = new Map<string, { method: string; path: string }>();
    for (const entry of this.routes) {
      if (entry.method === "ALL") continue;
      seen.set(`${entry.method} ${entry.path}`, {
        method: entry.method,
        path: entry.path,
      });
    }
    return [...seen.values()];
  }

  fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const chain: { handler: Middleware; params: Record<string, string> }[] = [];
    for (const entry of this.routes) {
      if (entry.method !== "ALL" && entry.method !== request.method) continue;
      const params = matchPath(entry.path, path);
      if (!params) continue;
      chain.push({ handler: entry.handler, params });
    }
    const params = Object.assign({}, ...chain.map((link) => link.params));
    const c = new Context<E>(request, url, params);

    const run = async (index: number): Promise<void> => {
      const link = chain[index];
      if (!link) {
        c.res ??= this.#notFound(c);
        return;
      }
      try {
        const result = await link.handler(c as unknown as Context, () =>
          run(index + 1),
        );
        if (result instanceof Response) c.res = result;
      } catch (error) {
        c.res = this.#onError(
          error instanceof Error ? error : new Error(String(error)),
          c,
        );
      }
    };
    await run(0);
    return c.res ?? this.#notFound(c);
  };

  /** Test helper: a request to `path` on a dummy origin. */
  request(path: string, init?: RequestInit): Promise<Response> {
    return this.fetch(new Request(new URL(path, "http://localhost"), init));
  }
}
