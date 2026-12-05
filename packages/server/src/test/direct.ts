/** Test helpers for level 1: identity, proof of income and wallet money. */
import { createHmac } from "node:crypto";
import {
  DevProofVerifier,
  generatePersona,
  type PersonaId,
  sixMonthHistory,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { directLoans, walletEntries } from "../db/schema";
import { diditCanonicalJson } from "../integrations/didit";
import { acceptDirectOffer, proveDirectIncome } from "../services/direct-loans";
import { type TestApp, testConfig } from "./app";
import { TEST_NOW_MS, TEST_NOW_S } from "./auth";
import { DEV_WITNESSES, signProof } from "./proofs";
import { RECLAIM_TEST } from "./reclaim";

export const DIDIT_SECRET = "didit-webhook-secret";
export const XENDIT_TOKEN = "xendit-callback-token";
export const SHOP: PersonaId = "warung_qris_lancar";

export const DIRECT_OVERRIDES = {
  devWitnesses: DEV_WITNESSES,
  demoTools: true,
  demoIncome: true,
  integrations: {
    publicAppUrl: "https://lokartha.test",
    didit: {
      apiKey: "didit-key",
      workflowId: "wf-1",
      webhookSecret: DIDIT_SECRET,
    },
    reclaim: RECLAIM_TEST,
    zkFetch: { appId: "app", appSecret: "secret" },
    xendit: { secretKey: "xnd_test", webhookToken: XENDIT_TOKEN },
  },
};

/** A sample shop with the six months of history the PRD asks for. */
export const sample = (shop: PersonaId = SHOP) =>
  sixMonthHistory(generatePersona(shop, 1));

/** The name on the sample shop's bank account. */
export const holderName = (shop: PersonaId = SHOP): string =>
  generatePersona(shop, 1).statement.accountHolderName;

/** Answers provider calls by URL fragment; any other call fails the test. */
export function stubProviders(routes: Record<string, unknown>): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const match = Object.keys(routes).find((part) => url.includes(part));
    if (!match) throw new Error(`unexpected fetch ${url}`);
    return Response.json(routes[match]);
  });
}

function post(
  t: TestApp,
  path: string,
  body: string,
  headers: Record<string, string>,
) {
  return t.app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

/** Delivers a signed Didit webhook. */
export function diditWebhook(t: TestApp, payload: unknown) {
  const raw = JSON.stringify(payload);
  return post(t, "/webhooks/didit", raw, {
    "X-Signature-V2": createHmac("sha256", DIDIT_SECRET)
      .update(diditCanonicalJson(raw))
      .digest("hex"),
    "X-Timestamp": String(TEST_NOW_S),
  });
}

export function xenditWebhook(
  t: TestApp,
  payload: unknown,
  token = XENDIT_TOKEN,
) {
  return post(t, "/webhooks/xendit", JSON.stringify(payload), {
    "x-callback-token": token,
  });
}

/** Runs the whole hosted identity check for `did`, ending verified under `name`. */
export async function verifyIdentity(
  t: TestApp,
  did: string,
  name: string = holderName(),
): Promise<void> {
  const userId = await t.userId(did);
  stubProviders({
    "/session/sess-1/decision/": {
      session_id: "sess-1",
      status: "Approved",
      vendor_data: `direct:${userId}`,
      id_verifications: [
        {
          status: "Approved",
          full_name: name,
          document_number: "3201010101010001",
        },
      ],
    },
    "verification.didit.me/v3/session/": {
      session_id: "sess-1",
      url: "https://verify.didit.me/s/1",
      status: "Not Started",
    },
  });
  const started = await t.call(did, "POST", "/identity/session", {});
  if (started.status !== 201) throw new Error("identity session failed");
  const done = await diditWebhook(t, {
    session_id: "sess-1",
    status: "Approved",
  });
  if (done.status !== 200) throw new Error("identity webhook failed");
  vi.restoreAllMocks();
}

/** Accepts a sample bank statement for a request, as the Reclaim callback would. */
export async function proveIncome(
  t: TestApp,
  loanId: string,
  options: {
    shop?: PersonaId;
    payload?: unknown;
    refs?: { applicationRef: string; applicantRef: string };
    nowMs?: number;
    /** Leave the offer unanswered instead of accepting it. */
    offerOnly?: boolean;
  } = {},
) {
  const [row] = await t.db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!row) throw new Error("no loan");
  const nowMs = options.nowMs ?? TEST_NOW_MS;
  const at = { timestampS: Math.floor(nowMs / 1000) - 60 };
  // A shop without QRIS borrows the sample shop's: these tests are about the rest.
  const sales = sample(options.shop);
  const qrisProof = await signProof(
    sales.qris ? sales : sample(),
    "qris",
    options.refs ?? row,
    at,
  );
  const proof = await signProof(
    sample(options.shop),
    "bank",
    options.refs ?? row,
    {
      timestampS: Math.floor(nowMs / 1000) - 60,
      ...(options.payload === undefined ? {} : { payload: options.payload }),
    },
  );
  const scored = await proveDirectIncome(
    {
      db: t.db,
      config: { ...testConfig, devWitnesses: DEV_WITNESSES },
      nowMs,
      verifier: new DevProofVerifier(),
    },
    { loanId, proof, qrisProof },
  );
  if (options.offerOnly || scored.status !== "offered") return scored;
  return acceptDirectOffer(t.db, {
    loanId,
    userId: row.borrowerUserId,
    nowMs,
  });
}

/** Marks `did` as identity-checked, as the demo KTP button does. */
export async function demoIdentity(t: TestApp, did: string): Promise<void> {
  const response = await t.call(did, "POST", "/identity/demo", {});
  if (response.status !== 201) throw new Error("demo identity failed");
}

/** Puts spendable money in a wallet, as a settled top-up would. */
export async function giveMoney(t: TestApp, did: string, amount: number) {
  await t.admin
    .insert(walletEntries)
    .values({ userId: await t.userId(did), kind: "topup", amount });
}
