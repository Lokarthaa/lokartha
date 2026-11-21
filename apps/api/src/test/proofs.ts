import {
  type DevProof,
  type PersonaData,
  type SourceKind,
  signDevProof,
} from "@lokartha/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
