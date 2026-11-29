import type { PersonaId } from "@lokartha/shared";
import type { Hono } from "hono";
import { generatePrivateKey } from "viem/accounts";
import { expect } from "vitest";
import type { DemoSourcesConfig } from "./config";
import { createApp } from "./create-app";

export const PASSWORD = "demo-password-for-tests";
export const SECRET = "test-session-secret-with-at-least-32-chars";
export const SEED = 1;
export const START = 1_800_000_000_000;

export interface Harness {
  app: Hono;
  config: DemoSourcesConfig;
  advance(ms: number): void;
}

export function harness(over: Partial<DemoSourcesConfig> = {}): Harness {
  let nowMs = START;
  const config: DemoSourcesConfig = {
    loginPassword: PASSWORD,
    sessionSecret: SECRET,
    signerKeys: {
      bank: generatePrivateKey(),
      qris: generatePrivateKey(),
      payroll: generatePrivateKey(),
      ideb: generatePrivateKey(),
    },
    personaSeed: SEED,
    production: false,
    now: () => nowMs,
    ...over,
  };
  return {
    app: createApp(config),
    config,
    advance: (ms) => {
      nowMs += ms;
    },
  };
}

export function loginRequest(
  app: Hono,
  svc: string,
  username: string,
  password: string,
  ip = "10.0.0.1",
): Response | Promise<Response> {
  return app.request(`/${svc}/login`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-forwarded-for": ip,
    },
    body: new URLSearchParams({ username, password }).toString(),
  });
}

/** Logs in and returns the `name=value` cookie pair to send back. */
export async function login(
  app: Hono,
  svc: string,
  persona: PersonaId,
): Promise<string> {
  const res = await loginRequest(app, svc, persona, PASSWORD);
  expect(res.status).toBe(302);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).not.toBeNull();
  return (setCookie as string).split(";")[0] as string;
}

export function get(
  app: Hono,
  path: string,
  cookie?: string,
): Response | Promise<Response> {
  return app.request(path, cookie ? { headers: { cookie } } : undefined);
}
