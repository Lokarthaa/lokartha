import {
  koperasiPoolAbi,
  mockIdrxAbi,
  type SourceKind,
  toUnits,
} from "@lokartha/shared";
import { eq, ne } from "drizzle-orm";
import {
  type Address,
  type Hex,
  keccak256,
  stringToBytes,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chainClients } from "../chain/clients";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import { applications, borrowers, relayerJobs } from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import type { JobKind } from "../relayer/jobs";
import { registerJobHandlers } from "../relayer/register";
import {
  ADMIN_DID,
  bindTestWallet,
  seedBorrowerMember,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
} from "../test/app";
import type { TestChain } from "../test/chain";
import type { TestDb } from "../test/db";
import { DEV_WITNESSES, signProof } from "../test/proofs";
import { ensure, ensureEqual, ensureStatus } from "./ensure";
import { type PersonaChoice, personaOn } from "./persona-time";

/** 2026-11-01T00:00Z: the day of the personas' application date. */
export const FLOW_NOW_MS = Date.UTC(2026, 10, 1);
const NOW_S = FLOW_NOW_MS / 1000;
let photoCounter = 0;
const PNG = new Uint8Array(1024).fill(0);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const LANCAR = "warung_qris_lancar";
/** The persona a borrower brings unless the caller picks another. */
export const LANCAR_PERSONA: PersonaChoice = { id: LANCAR, seed: 1 };
export const REASON = "Arus kas stabil dan hasil kunjungan baik";

/** The contract's `LoanStatus` values the tests read. */
export const CHAIN_STATUS = {
  Submitted: 1,
  UnderReview: 2,
  Approved: 3,
  Rejected: 4,
  Active: 6,
  Restructured: 7,
  Defaulted: 9,
  WrittenOff: 10,
  Cancelled: 5,
  Repaid: 8,
} as const;

const consent = (
  kind: string,
  sources: string[],
  purpose: string,
): Record<string, unknown> => ({
  kind,
  textVersion: "2026-11-v1",
  scope: { sources, periodDays: 90, purpose, retentionDays: 365 },
});
const CASHFLOW_CONSENT = consent(
  "cashflow_scoring",
  ["bank", "qris", "payroll"],
  "Cashflow scoring for a loan application",
);
const CREDIT_CONSENT = consent(
  "credit_history_review",
  ["ideb"],
  "Credit history review for a loan application",
);

/** A koperasi with its pool on chain and the wallets of its signers. */
export interface PoolSetup {
  koperasiId: string;
  officerDid: string;
  officerKey: Hex;
  managerDid: string;
  managerKey: Hex;
  supervisorDid: string;
  supervisorKey: Hex;
  pool: Address;
  governance: Address;
}

/** A borrower with an application submitted and confirmed on chain. */
export interface Applied extends PoolSetup {
  applicationId: string;
  applicationRef: string;
  applicantRef: string;
  did: string;
  /** The persona whose evidence this borrower sends. */
  persona: PersonaChoice;
}

export interface PreparedBody {
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: {
      nonce: string;
      deadline: string;
    } & Record<string, unknown>;
  };
  nonce: string;
}

export async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** What the tests read of the pool's `getLoan`. */
export interface LoanView {
  status: number;
  principal: bigint;
  termWeeks: number;
  weeklyInstallment: bigint;
  totalDue: bigint;
  paid: bigint;
  scheduleStart: bigint;
  scheduleWeeks: number;
  paidSinceSchedule: bigint;
  restructureCount: number;
  principalRepaid: bigint;
  writtenDown: bigint;
  termsCommitment: Hex;
  approvedAt: bigint;
}

/** The signing keys of a koperasi's three roles. */
export interface SignerKeys {
  officer: Hex;
  manager: Hex;
  supervisor: Hex;
}

/** The stages of a loan the flow reports as it reaches them, for a caller that narrates. */
export type FlowStep =
  | "membership"
  | "kyc"
  | "consents"
  | "application"
  | "proofs"
  | "features"
  | "score"
  | "start_review"
  | "credit_review"
  | "field_visit"
  | "decision"
  | "approval_signature";

export interface LoanFlowOptions {
  /** A database to run on, instead of the one `testDb()` picks. */
  database?: TestDb;
  /** Called as the flow starts each stage. */
  onStep?: (step: FlowStep) => void;
}

export interface LoanFlow {
  chain: TestChain;
  chainConfig: ApiConfig["chain"];
  t: TestApp;
  clients: ReturnType<typeof chainClients>;
  /** Mint idle cash straight into the pool, as a bank deposit that settled would. */
  fund(pool: Address, rupiah: number, ref: string): Promise<void>;
  /** A cash deposit through the routes (recorded by the manager, settled by the admin) that is drained: the pool and the escrow ledger are both funded. */
  deposit(setup: PoolSetup, rupiah: number, ref: string): Promise<void>;
  /** A koperasi with a pool on chain, created by the admin's wallet. The signers use `keys`, or fresh keys. */
  provision(slug: string, keys?: SignerKeys): Promise<PoolSetup>;
  /** A KYC-verified member of the pool's koperasi with a submitted application for `amount` (2,000,000 by default), who brings `persona`'s evidence (the lancar warung by default). */
  apply(
    setup: PoolSetup,
    slug: string,
    amount?: number,
    persona?: PersonaChoice,
  ): Promise<Applied>;
  drainRaw(): ReturnType<typeof drain>;
  /** Drains until the handler of `stopAfter` has run: the jobs that follow it stay queued. */
  drainUntil(stopAfter: JobKind): ReturnType<typeof drain>;
  /** Blocks a transaction needs on top of it before the relayer confirms its job (1 at first). */
  setConfirmations(blocks: number): void;
  /** Mine empty blocks on the test chain. */
  mine(blocks: number): Promise<void>;
  /** Drain the relayer; nothing may revert, fail or be retried. */
  drainAll(): Promise<void>;
  /** The officer asks for the typed data of a koperasi action (restructure, default, write-down). */
  prepareAction(
    applied: Applied,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<Response>;
  /** The officer signs a prepared action with `key` (their own by default) and sends it. */
  signAction(
    applied: Applied,
    action: string,
    prepared: PreparedBody,
    key?: Hex,
  ): Promise<Response>;
  /** Move the simulated clock, and the local chain's, forward without running a day. */
  advanceDays(days: number): Promise<void>;
  /** An officer-signed action that is prepared, signed, sent (202) and drained. */
  recover(
    applied: Applied,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<void>;
  /** An active loan 98 days on (91 past due), marked defaulted by the officer and confirmed. */
  defaultLoan(applied: Applied): Promise<void>;
  loanOf(applied: Applied): Promise<LoanView>;
  idleCash(pool: Address): Promise<bigint>;
  tokenBalance(holder: Address): Promise<bigint>;
  dbStatus(applied: Applied): Promise<string | undefined>;
  appPath(applied: Applied, rest: string): string;
  /** One signed proof of the borrower's persona for `kind`, dated the day the clock is on, sent to the application. */
  prove(applied: Applied, kind: SourceKind): Promise<void>;
  /** Proofs, features and a signed score; returns the recommended limit. */
  scored(applied: Applied): Promise<number>;
  /** Start review, a credit review and a field visit. */
  reviewed(applied: Applied): Promise<void>;
  /** The officer decides: the decision and the typed data to sign, not yet signed. */
  decide(
    applied: Applied,
    principal: number,
    termWeeks?: number,
  ): Promise<PreparedBody>;
  /** The officer signs the prepared decision and sends the signature. */
  signApprove(applied: Applied, prepared: PreparedBody): Promise<Response>;
  /** The officer decides, signs and the pool approves. */
  approve(
    applied: Applied,
    principal: number,
    termWeeks?: number,
  ): Promise<void>;
  /** A funded pool and an application approved on chain: the point where the borrower sees terms. */
  approvedLoan(
    slug: string,
    cash?: number,
  ): Promise<{ applied: Applied; principal: number }>;
  /** The borrower reads the terms and agrees; the relayer pays the loan out. */
  confirmTerms(applied: Applied): Promise<void>;
  /** An approved loan the borrower agreed to and was paid out: Active on chain, `active` in the database. */
  activeLoan(
    slug: string,
    cash?: number,
  ): Promise<{ applied: Applied; principal: number }>;
}

/** The largest round principal the recommendation covers, within the single-approval limit. */
export const within = (limit: number): number =>
  Math.max(2_000_000, Math.floor(Math.min(limit, 5_000_000) / 1_000) * 1_000);

export const DEFAULT_CASH = 500_000_000;

/**
 * The steps of a loan from pool provisioning to an approved application,
 * shared by the tests of terms, disbursement and deposits. The chain's clock
 * is set a minute past the end of the personas' evidence period.
 */
export async function createLoanFlow(
  chain: TestChain,
  overrides: Partial<ApiConfig> = {},
  options: LoanFlowOptions = {},
): Promise<LoanFlow> {
  const step = (name: FlowStep): void => options.onStep?.(name);
  const chainConfig: ApiConfig["chain"] = {
    rpcUrl: chain.rpcUrl,
    chainId: chain.deployments.chainId,
    keys: {
      relayer: chain.keys.relayer,
      attestor: chain.keys.attestor,
      scorer: chain.keys.scorer,
      bridge: chain.keys.bridge,
    },
    feeRecipient: chain.deployments.roles.deployer,
    deployments: chain.deployments,
  };
  const live = chainClients(chainConfig);
  const t = await testApp(
    { devWitnesses: DEV_WITNESSES, chain: chainConfig, ...overrides },
    FLOW_NOW_MS,
    undefined,
    options.database ? { database: options.database } : {},
  );
  // The registry judges `periodEnd` by block time: run the chain on the test
  // clock, a minute past the evidence period's end.
  const response = await fetch(chain.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setTime",
      params: [NOW_S + 60],
    }),
  });
  ensure(response.ok, "anvil_setTime failed");

  const appPath = (applied: Applied, rest: string): string =>
    `/applications/${applied.applicationId}${rest}`;

  async function fund(
    pool: Address,
    rupiah: number,
    ref: string,
  ): Promise<void> {
    const hash = await live.wallets.bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToPool",
      args: [
        pool,
        toUnits(rupiah),
        0,
        keccak256(stringToBytes(`deposit:${ref}`)),
        zeroHash,
      ],
    });
    await live.public.waitForTransactionReceipt({ hash });
  }

  async function deposit(
    setup: PoolSetup,
    rupiah: number,
    ref: string,
  ): Promise<void> {
    const recorded = await t.call(
      setup.managerDid,
      "POST",
      `/fiat/koperasi/${setup.koperasiId}/deposits`,
      { amount: rupiah, ref },
    );
    await ensureStatus(recorded, 201, "record the deposit");
    const { id } = await json<{ id: string }>(recorded);
    const settled = await t.call(
      ADMIN_DID,
      "POST",
      `/fiat/deposits/${id}/settle`,
    );
    await ensureStatus(settled, 202, "settle the deposit");
    await drainAll();
  }

  async function provision(
    slug: string,
    keys?: SignerKeys,
  ): Promise<PoolSetup> {
    const koperasi = await seedKoperasi(t, slug);
    const officerKey = keys?.officer ?? generatePrivateKey();
    const managerKey = keys?.manager ?? generatePrivateKey();
    const supervisorKey = keys?.supervisor ?? generatePrivateKey();
    await bindTestWallet(t, koperasi.officerDid, officerKey);
    await bindTestWallet(t, koperasi.managerDid, managerKey);
    await bindTestWallet(t, koperasi.supervisorDid, supervisorKey);
    const { poolAddress, governanceAddress } = await seedPool(
      t,
      koperasi.koperasiId,
      chain,
    );
    return {
      koperasiId: koperasi.koperasiId,
      officerDid: koperasi.officerDid,
      officerKey,
      managerDid: koperasi.managerDid,
      managerKey,
      supervisorDid: koperasi.supervisorDid,
      supervisorKey,
      pool: poolAddress,
      governance: governanceAddress,
    };
  }

  let confirmations = 1;

  async function mine(blocks: number): Promise<void> {
    for (let i = 0; i < blocks; i++) {
      await live.public.request({
        method: "evm_mine" as never,
        params: [] as never,
      });
    }
  }

  function drainRaw(): ReturnType<typeof drain> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, t.clock);
    return drain({
      db: t.db,
      clients: live,
      clock: fixedClock(FLOW_NOW_MS),
      handlers,
      receiptPollMs: 50,
      confirmations,
    });
  }

  function drainUntil(stopAfter: JobKind): ReturnType<typeof drain> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, fixedClock(FLOW_NOW_MS));
    const stop = new AbortController();
    const inner = handlers.get(stopAfter);
    if (!inner) throw new Error(`no handler for ${stopAfter}`);
    handlers.set(stopAfter, async (tx, job, receipt) => {
      await inner(tx, job, receipt);
      stop.abort();
    });
    return drain({
      db: t.db,
      clients: live,
      clock: fixedClock(FLOW_NOW_MS),
      handlers,
      signal: stop.signal,
      receiptPollMs: 50,
      confirmations,
    });
  }

  async function drainAll(): Promise<void> {
    const result = await drainRaw();
    const clean =
      result.reverted === 0 &&
      result.failed === 0 &&
      result.needsReconcile === 0 &&
      result.retried === 0;
    // A drain that did not confirm everything names the jobs that did not.
    const unconfirmed = clean
      ? []
      : await t.admin
          .select({
            kind: relayerJobs.kind,
            functionName: relayerJobs.functionName,
            status: relayerJobs.status,
            lastError: relayerJobs.lastError,
          })
          .from(relayerJobs)
          .where(ne(relayerJobs.status, "confirmed"));
    ensure(
      clean,
      `the drain left jobs unconfirmed: ${JSON.stringify(unconfirmed)} (${JSON.stringify(result)})`,
    );
  }

  async function apply(
    setup: PoolSetup,
    slug: string,
    amount = 2_000_000,
    persona: PersonaChoice = LANCAR_PERSONA,
  ): Promise<Applied> {
    const did = `did:privy:${slug}-borrower`;
    step("membership");
    await seedBorrowerMember(t, setup.koperasiId, setup.managerDid, did);
    step("kyc");
    const kyc = new FormData();
    kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
    kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
    kyc.set("fixtureId", persona.id);
    kyc.set("koperasiId", setup.koperasiId);
    await ensureStatus(await t.callForm(did, "POST", "/kyc", kyc), 201, "eKYC");
    step("consents");
    for (const body of [CASHFLOW_CONSENT, CREDIT_CONSENT]) {
      const consented = await t.call(did, "POST", "/consents", {
        ...body,
        koperasiId: setup.koperasiId,
      });
      await ensureStatus(consented, 201, "consent");
    }
    step("application");
    const created = await t.call(did, "POST", "/applications", {
      koperasiId: setup.koperasiId,
      amount,
      tenorWeeks: 8,
      purpose: "stok barang",
    });
    await ensureStatus(created, 201, "application");
    const application = await json<{ id: string; applicationRef: string }>(
      created,
    );
    const [borrower] = await t.db
      .select()
      .from(borrowers)
      .where(eq(borrowers.koperasiId, setup.koperasiId));
    if (!borrower) throw new Error("no borrower");
    await drainAll();
    return {
      ...setup,
      applicationId: application.id,
      applicationRef: application.applicationRef,
      applicantRef: borrower.applicantRef,
      did,
      persona,
    };
  }

  function signWith(key: Hex, body: PreparedBody): Promise<Hex> {
    const { domain, types, primaryType, message } = body.typedData;
    return privateKeyToAccount(key).signTypedData({
      domain,
      types,
      primaryType,
      message: {
        ...message,
        nonce: BigInt(message.nonce),
        deadline: BigInt(message.deadline),
      },
    });
  }

  async function prove(applied: Applied, kind: SourceKind): Promise<void> {
    // The evidence ends the day before the application and the proof is a minute old, on whatever day the clock is on.
    const nowMs = t.clock.nowMs();
    const persona = personaOn(
      applied.persona,
      new Date(nowMs).toISOString().slice(0, 10),
    );
    const proof = await signProof(
      persona,
      kind,
      {
        applicationRef: applied.applicationRef,
        applicantRef: applied.applicantRef,
      },
      { timestampS: Math.floor(nowMs / 1000) - 60 },
    );
    const sent = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/proofs"),
      {
        proof,
      },
    );
    await ensureStatus(sent, 201, "source proof");
  }

  async function scored(applied: Applied): Promise<number> {
    step("proofs");
    for (const kind of ["bank", "qris"] as const) {
      await prove(applied, kind);
    }
    step("features");
    const features = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/features"),
    );
    await ensureStatus(features, 201, "features");
    await drainAll();
    step("score");
    const score = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/scores"),
    );
    await ensureStatus(score, 201, "score");
    const body = await json<{ signed: boolean; limit: number }>(score);
    ensure(body.signed === true, "the score was not signed");
    return body.limit;
  }

  async function officerApproves(
    applied: Applied,
    action: string,
  ): Promise<Response> {
    const prepared = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}/prepare`),
    );
    await ensureStatus(prepared, 200, `prepare ${action}`);
    const ready = await json<PreparedBody>(prepared);
    return t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}`),
      {
        nonce: ready.nonce,
        signature: await signWith(applied.officerKey, ready),
      },
    );
  }

  function prepareAction(
    applied: Applied,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    return t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}/prepare`),
      body,
    );
  }

  async function signAction(
    applied: Applied,
    action: string,
    prepared: PreparedBody,
    key: Hex = applied.officerKey,
  ): Promise<Response> {
    return t.call(
      applied.officerDid,
      "POST",
      appPath(applied, `/approvals/${action}`),
      { nonce: prepared.nonce, signature: await signWith(key, prepared) },
    );
  }

  async function advanceDays(days: number): Promise<void> {
    const moved = await t.call(ADMIN_DID, "POST", "/admin/sim/advance", {
      days,
    });
    await ensureStatus(moved, 200, "advance the clock");
  }

  async function recover(
    applied: Applied,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<void> {
    const prepared = await prepareAction(applied, action, body);
    await ensureStatus(prepared, 200, `prepare ${action}`);
    const sent = await signAction(
      applied,
      action,
      await json<PreparedBody>(prepared),
    );
    await ensureStatus(sent, 202, `sign ${action}`);
    await drainAll();
  }

  async function defaultLoan(applied: Applied): Promise<void> {
    // The first installment is due a week in; the loan defaults past 90 days.
    await advanceDays(98);
    await recover(applied, "MarkDefault");
    ensureEqual(
      (await loanOf(applied)).status,
      CHAIN_STATUS.Defaulted,
      "chain status",
    );
    ensureEqual(await dbStatus(applied), "defaulted", "database status");
  }

  async function reviewed(applied: Applied): Promise<void> {
    step("start_review");
    await ensureStatus(
      await officerApproves(applied, "StartReview"),
      202,
      "start review",
    );
    await drainAll();
    step("credit_review");
    const review = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/credit-review"),
      {
        note: "Riwayat kredit diperiksa",
        overrideReason: "Laporan iDeb belum tersedia, dinilai manual",
      },
    );
    await ensureStatus(review, 201, "credit review");
    step("field_visit");
    const rating = { rating: 4, note: "Baik" };
    photoCounter += 1;
    const visit = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/field-visits"),
      {
        form: {
          character: rating,
          capacity: rating,
          capital: rating,
          collateral: rating,
          condition: rating,
        },
        photo: {
          source: "camera",
          capturedAt: new Date(t.clock.nowMs() - 60_000).toISOString(),
          sha256: photoCounter.toString(16).padStart(64, "0"),
        },
        lat: -6.175392,
        lng: 106.827153,
        accuracyM: 10,
      },
    );
    await ensureStatus(visit, 201, "field visit");
  }

  async function decide(
    applied: Applied,
    principal: number,
    termWeeks = 8,
  ): Promise<PreparedBody> {
    step("decision");
    const decided = await t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/decision"),
      { kind: "approve", principal, termWeeks, reason: REASON },
    );
    await ensureStatus(decided, 201, "decision");
    return json<PreparedBody>(decided);
  }

  async function signApprove(
    applied: Applied,
    prepared: PreparedBody,
  ): Promise<Response> {
    step("approval_signature");
    return t.call(
      applied.officerDid,
      "POST",
      appPath(applied, "/approvals/Approve"),
      {
        nonce: prepared.nonce,
        signature: await signWith(applied.officerKey, prepared),
      },
    );
  }

  async function approve(
    applied: Applied,
    principal: number,
    termWeeks = 8,
  ): Promise<void> {
    const prepared = await decide(applied, principal, termWeeks);
    const sent = await signApprove(applied, prepared);
    await ensureStatus(sent, 202, "Approve signature");
    await drainAll();
    ensureEqual(await dbStatus(applied), "approved", "database status");
  }

  async function dbStatus(applied: Applied): Promise<string | undefined> {
    const [row] = await t.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applied.applicationId));
    return row?.status;
  }

  async function approvedLoan(
    slug: string,
    cash = DEFAULT_CASH,
  ): Promise<{ applied: Applied; principal: number }> {
    const setup = await provision(slug);
    await deposit(setup, cash, slug);
    const applied = await apply(setup, slug);
    const limit = await scored(applied);
    await reviewed(applied);
    const principal = within(limit);
    await approve(applied, principal);
    return { applied, principal };
  }

  const loanOf = (applied: Applied): Promise<LoanView> =>
    live.public.readContract({
      address: applied.pool,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [loanIdOf(applied.applicationRef)],
    });

  async function confirmTerms(applied: Applied): Promise<void> {
    const agreed = await t.call(
      applied.did,
      "POST",
      appPath(applied, "/terms"),
      { agree: true, askedForOtherFees: false },
    );
    await ensureStatus(agreed, 202, "terms");
    await drainAll();
  }

  async function activeLoan(
    slug: string,
    cash = DEFAULT_CASH,
  ): Promise<{ applied: Applied; principal: number }> {
    const loan = await approvedLoan(slug, cash);
    await confirmTerms(loan.applied);
    ensureEqual(
      (await loanOf(loan.applied)).status,
      CHAIN_STATUS.Active,
      "chain status",
    );
    ensureEqual(await dbStatus(loan.applied), "active", "database status");
    return loan;
  }

  return {
    chain,
    chainConfig,
    t,
    clients: live,
    fund,
    deposit,
    provision,
    apply,
    drainRaw,
    drainUntil,
    setConfirmations: (blocks) => {
      confirmations = blocks;
    },
    mine,
    drainAll,
    prepareAction,
    signAction,
    advanceDays,
    recover,
    defaultLoan,
    loanOf,
    idleCash: (pool) =>
      live.public.readContract({
        address: pool,
        abi: koperasiPoolAbi,
        functionName: "idleCash",
      }),
    tokenBalance: (holder) =>
      live.public.readContract({
        address: chain.deployments.mockIdrx,
        abi: mockIdrxAbi,
        functionName: "balanceOf",
        args: [holder],
      }),
    dbStatus,
    appPath,
    prove,
    scored,
    reviewed,
    decide,
    signApprove,
    approve,
    approvedLoan,
    confirmTerms,
    activeLoan,
  };
}
