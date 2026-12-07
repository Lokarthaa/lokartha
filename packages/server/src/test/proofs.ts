import { readFileSync } from "node:fs";
import {
  type BankStatement,
  canonicalJson,
  claimIdentifier,
  type DevProof,
  type PersonaData,
  type ReclaimProof,
  type SourceKind,
  serializeClaim,
  signDevProof,
  type ZkFetchKind,
  zkFetchSpec,
} from "@lokartha/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { ReclaimConfig } from "../config";
import { TEST_NOW_S } from "./auth";

/** One dev witness key per source kind; vitest loads this module once per file. */
export const DEV_KEYS: Record<SourceKind, `0x${string}`> = {
  bank: generatePrivateKey(),
  qris: generatePrivateKey(),
  payroll: generatePrivateKey(),
  ideb: generatePrivateKey(),
};

/** The witness addresses the app must trust to accept proofs from `DEV_KEYS`. */
export const DEV_WITNESSES = {
  bank: privateKeyToAccount(DEV_KEYS.bank).address,
  qris: privateKeyToAccount(DEV_KEYS.qris).address,
  payroll: privateKeyToAccount(DEV_KEYS.payroll).address,
  ideb: privateKeyToAccount(DEV_KEYS.ideb).address,
};

export const PROOF_URLS: Record<SourceKind, string> = {
  bank: "http://localhost:3100/bank/api/statement",
  qris: "http://localhost:3100/qris/api/settlements",
  payroll: "http://localhost:3100/hr/api/slips",
  ideb: "http://localhost:3100/ideb/api/report",
};

export interface ProofOptions {
  month?: string;
  payload?: unknown;
  timestampS?: number;
  key?: `0x${string}`;
}

export interface ProofBinding {
  applicationRef: string;
  applicantRef: string;
}

/** The persona's data for one source kind. */
export function payloadOf(persona: PersonaData, kind: SourceKind): unknown {
  switch (kind) {
    case "bank":
      return persona.statement;
    case "qris":
      return persona.qris;
    case "payroll":
      return persona.payroll;
    case "ideb":
      return persona.ideb;
  }
}

/** A dev proof of `persona`'s `kind` data, bound to `binding`. */
export function signProof(
  persona: PersonaData,
  kind: SourceKind,
  binding: ProofBinding,
  opts: ProofOptions = {},
): Promise<DevProof> {
  return signDevProof({
    kind,
    url: opts.month
      ? `${PROOF_URLS[kind]}?month=${opts.month}`
      : PROOF_URLS[kind],
    payload: opts.payload ?? payloadOf(persona, kind),
    binding,
    timestampS: opts.timestampS ?? TEST_NOW_S - 60,
    privateKey: opts.key ?? DEV_KEYS[kind],
  });
}

/**
 * The persona's bank statement cut down to one calendar month, with the
 * opening balance carried over from the transactions before it.
 */
export function statementOfMonth(
  statement: BankStatement,
  month: string,
): BankStatement {
  const [year, number] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year ?? 0, number ?? 0, 0)).getUTCDate();
  const start = `${month}-01`;
  const before = statement.transactions.filter((tx) => tx.date < start);
  return {
    ...statement,
    periodStart: start,
    periodEnd: `${month}-${String(lastDay).padStart(2, "0")}`,
    openingBalance: before.at(-1)?.balanceAfter ?? statement.openingBalance,
    transactions: statement.transactions.filter((tx) =>
      tx.date.startsWith(`${month}-`),
    ),
  };
}

/** The Reclaim attestor of the real bank proof fixture. */
export const REAL_RECLAIM_ATTESTOR =
  "0x244897572368eadf65bfbc5aec98d8e5443a9072";
export const REAL_RECLAIM_BINDING: ProofBinding = {
  applicationRef: "test-app-0001",
  applicantRef: "test-applicant-0001",
};
/** When the attestor signed the real proof: 2026-11-30T02:00:18Z. */
export const REAL_RECLAIM_TIMESTAMP_S = 1_796_004_018;

/** A real Reclaim bank statement proof (fictional demo data), bound to `REAL_RECLAIM_BINDING`. */
export function realReclaimProof(): ReclaimProof {
  return JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/shared/src/proofs/__fixtures__/reclaim-bank-statement.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as ReclaimProof;
}

/** An attestor key for synthetic Reclaim proofs; vitest loads this module once per file. */
export const RECLAIM_ATTESTOR_KEY = generatePrivateKey();

export const RECLAIM_ORIGIN = "https://lokartha-iota.vercel.app";
const RECLAIM_HASHES = {
  bank: "0x3250bbeee2f18dbffed056f967e4ed45ac42395d716169c008dc6f2ff4a3b8d4",
  qris: `0x${"11".repeat(32)}`,
} as const;
const RECLAIM_PATHS = {
  bank: "/bank/api/statement",
  qris: "/qris/api/settlements",
} as const;

/**
 * The Reclaim config that trusts the real attestor and `RECLAIM_ATTESTOR_KEY`
 * for bank and QRIS proofs at the demo sources.
 */
export const RECLAIM_CONFIG: ReclaimConfig = {
  attestors: [
    REAL_RECLAIM_ATTESTOR,
    privateKeyToAccount(RECLAIM_ATTESTOR_KEY).address,
  ],
  origin: RECLAIM_ORIGIN,
  providers: {
    bank: {
      providerHashes: [RECLAIM_HASHES.bank],
      url: `${RECLAIM_ORIGIN}${RECLAIM_PATHS.bank}`,
    },
    qris: {
      providerHashes: [RECLAIM_HASHES.qris],
      url: `${RECLAIM_ORIGIN}${RECLAIM_PATHS.qris}`,
    },
  },
};

/**
 * A Reclaim-shaped proof (`provider: "http"`, refs and provider hash in the
 * signed context) of `persona`'s bank or QRIS data, signed by an attestor key.
 */
export async function signReclaimProof(
  persona: PersonaData,
  kind: "bank" | "qris",
  binding: ProofBinding,
  opts: ProofOptions = {},
): Promise<ReclaimProof> {
  const attestor = privateKeyToAccount(opts.key ?? RECLAIM_ATTESTOR_KEY);
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const timestampS = opts.timestampS ?? TEST_NOW_S - 60;
  const data = canonicalJson(opts.payload ?? payloadOf(persona, kind));
  const path = `${RECLAIM_ORIGIN}${RECLAIM_PATHS[kind]}`;
  const parameters = canonicalJson({
    url: opts.month ? `${path}?month=${opts.month}` : path,
    method: "GET",
  });
  const context = canonicalJson({
    ...binding,
    extractedParameters: { data },
    providerHash: RECLAIM_HASHES[kind],
    reclaimSessionId: "session-1",
  });
  const identifier = claimIdentifier("http", parameters, context);
  const signature = await attestor.signMessage({
    message: serializeClaim({ identifier, owner, timestampS, epoch: 1 }),
  });
  return {
    identifier,
    claimData: {
      provider: "http",
      parameters,
      owner,
      timestampS,
      context,
      identifier,
      epoch: 1,
    },
    signatures: [signature],
    witnesses: [{ id: attestor.address, url: "https://attestor.invalid/x" }],
    extractedParameterValues: { data },
  };
}

/**
 * A proof shaped like zkFetch's of the link `url`: the refs ride in `contextMessage`
 * and the signed request carries the patterns the server asked for.
 */
export async function signZkFetchProof(
  persona: PersonaData,
  kind: ZkFetchKind,
  url: string,
  binding: ProofBinding,
  opts: { key?: `0x${string}`; timestampS?: number } = {},
): Promise<ReclaimProof> {
  const attestor = privateKeyToAccount(opts.key ?? RECLAIM_ATTESTOR_KEY);
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const timestampS = opts.timestampS ?? TEST_NOW_S - 60;
  const data = canonicalJson(payloadOf(persona, kind));
  const parameters = canonicalJson({
    url,
    method: "GET",
    ...zkFetchSpec(kind),
  });
  const context = canonicalJson({
    contextAddress: "0x0000000000000000000000000000000000000000",
    contextMessage: JSON.stringify(binding),
    extractedParameters: { data },
  });
  const identifier = claimIdentifier("http", parameters, context);
  const signature = await attestor.signMessage({
    message: serializeClaim({ identifier, owner, timestampS, epoch: 1 }),
  });
  return {
    identifier,
    claimData: {
      provider: "http",
      parameters,
      owner,
      timestampS,
      context,
      identifier,
      epoch: 1,
    },
    signatures: [signature],
    witnesses: [{ id: attestor.address, url: "https://attestor.invalid/x" }],
    extractedParameterValues: { data },
  };
}
