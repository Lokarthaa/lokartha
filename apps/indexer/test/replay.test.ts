import { readFileSync } from "node:fs";
import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  attestationEvent,
  bytes32,
  FEE,
  factoryEvent,
  govEvent,
  type Indexer,
  type Item,
  OFFRAMP,
  POOL,
  poolCreated,
  poolEvent,
  run,
  STRANGER,
  T0,
  tokenEvent,
  transfer,
  ZERO,
} from "./helpers.ts";

const OFFICER = "0x00000000000000000000000000000000000e0001";
const MANAGER = "0x00000000000000000000000000000000000e0002";
const SUPERVISOR = "0x00000000000000000000000000000000000e0003";
const NEWBIE = "0x00000000000000000000000000000000000e0004";
const OTHER_POOL = "0x00000000000000000000000000000000000a0002";
const OTHER_GOV = "0x00000000000000000000000000000000000b0002";

const PARAMS = {
  aprBps: [1800n, 2400n, 3000n],
  maxLoanBps: 2500n,
  singleApprovalLimit: 1_000_000_000n,
  maxOverrideBps: 12_000n,
  withdrawDelay: 300n,
  serviceFeeBps: 1000n,
};

const loanA = bytes32(0x21);
const loanB = bytes32(0x22);
const loanC = bytes32(0x23);
const loanD = bytes32(0x24);

const blockOf = (item: Item): number => item.block.number;

// One pool's full life over several WIB days, in block order. Each block gets
// its own timestamp; the days roll over at 17:00 UTC.
function realisticEvents(): Item[] {
  const at = (block: number) => ({
    block,
    ts: T0 + block * 6 * 3_600,
  });
  const e: Item[] = [];
  const pool = (name: string, p: Record<string, unknown>, block: number) =>
    e.push(poolEvent(name, p, at(block)));
  const gov = (name: string, p: Record<string, unknown>, block: number) =>
    e.push(govEvent(name, p, at(block)));
  const submit = (loanId: string, block: number) => {
    pool(
      "LoanSubmitted",
      {
        loanId,
        applicationCommitment: bytes32(0xa1),
        consentCommitment: bytes32(0xa2),
      },
      block,
    );
    pool("ReviewStarted", { loanId }, block);
  };
  const approve = (
    loanId: string,
    block: number,
    principal: bigint,
    isOverride = false,
  ) =>
    pool(
      "LoanApproved",
      { loanId, principal, termMonths: 6n, aprBps: 2400n, isOverride },
      block,
    );
  const disburse = (loanId: string, block: number, principal: bigint) => {
    pool(
      "LoanDisbursed",
      {
        loanId,
        principal,
        totalDue: (principal * 11n) / 10n,
        offRampRef: bytes32(0xb1),
      },
      block,
    );
    e.push(transfer(POOL, OFFRAMP, principal, at(block)));
  };
  const repay = (
    loanId: string,
    block: number,
    amount: bigint,
    principalPart: bigint,
    interestPart: bigint,
    fee: bigint,
    ref: number,
  ) => {
    e.push(transfer(ZERO, POOL, amount, at(block)));
    pool(
      "LoanRepaid",
      {
        loanId,
        amount,
        principalPart,
        interestPart,
        fee,
        paymentRef: bytes32(ref),
      },
      block,
    );
    if (fee > 0n) e.push(transfer(POOL, FEE, fee, at(block)));
  };

  // Creation, settings and signers.
  e.push(poolCreated(at(1)));
  e.push(
    factoryEvent("ScorerSet", { previous: OFFRAMP, current: STRANGER }, at(1)),
  );
  gov("ParamsSet", { params: PARAMS }, 1);
  gov("OffRampSet", { offRamp: OFFRAMP }, 1);
  gov("WithdrawalAccountSet", { withdrawalAccountRef: bytes32(0xac) }, 1);
  gov("SignerRegistered", { account: OFFICER, role: 1n }, 1);
  gov("SignerRegistered", { account: MANAGER, role: 2n }, 1);
  gov("SignerRegistered", { account: SUPERVISOR, role: 3n }, 1);
  e.push(tokenEvent("RegistrySet", { registry: STRANGER }, at(1)));

  // Funding.
  e.push(transfer(ZERO, POOL, 8_000_000n, at(2)));
  pool("Funded", { amount: 8_000_000n, ref: bytes32(0xf0) }, 2);
  e.push(
    tokenEvent(
      "PoolMint",
      {
        pool: POOL,
        amount: 8_000_000n,
        kind: 0n,
        ref: bytes32(0x71),
        loanId: bytes32(0),
      },
      at(2),
    ),
  );

  // Loan A: the happy path.
  submit(loanA, 3);
  approve(loanA, 3, 1_000_000n);
  pool("TermsConfirmed", { loanId: loanA, termsCommitment: bytes32(0xa4) }, 3);
  disburse(loanA, 4, 1_000_000n);
  repay(loanA, 5, 550_000n, 500_000n, 50_000n, 10_000n, 1);
  repay(loanA, 9, 550_000n, 500_000n, 50_000n, 10_000n, 2);
  pool("LoanFullyRepaid", { loanId: loanA }, 9);

  // Loan B: reverification, then rejection.
  submit(loanB, 6);
  pool(
    "ReverificationRequested",
    { loanId: loanB, reasonCommitment: bytes32(0xa5) },
    7,
  );
  pool("LoanRejected", { loanId: loanB, decisionCommitment: bytes32(0xa3) }, 8);

  // Loan C: approved by override, then cancelled.
  submit(loanC, 8);
  approve(loanC, 8, 2_000_000n, true);
  pool("LoanCancelled", { loanId: loanC }, 10);

  // Loan D: restructured, defaulted, written down, paid late.
  submit(loanD, 10);
  approve(loanD, 10, 2_000_000n);
  disburse(loanD, 11, 2_000_000n);
  repay(loanD, 12, 275_000n, 250_000n, 25_000n, 5_000n, 3);
  pool(
    "LoanRestructured",
    {
      loanId: loanD,
      newMonths: 12n,
      scheduleDue: 1_925_000n,
      reasonCommitment: bytes32(0xa6),
    },
    13,
  );
  pool("LoanDefaulted", { loanId: loanD, daysPastDue: 91n }, 20);
  pool(
    "LoanWrittenDown",
    { loanId: loanD, amount: 700_000n, remainingPrincipal: 1_050_000n },
    21,
  );
  repay(loanD, 22, 100_000n, 100_000n, 0n, 0n, 4);
  e.push(
    tokenEvent(
      "PoolMint",
      {
        pool: POOL,
        amount: 100_000n,
        kind: 1n,
        ref: bytes32(0x72),
        loanId: loanD,
      },
      at(22),
    ),
  );

  // Withdrawals: one executed, one cancelled.
  pool(
    "WithdrawalRequested",
    {
      requestId: bytes32(0x91),
      amount: 500_000n,
      accountRef: bytes32(0xac),
      executableAt: BigInt(T0 + 23 * 6 * 3_600 + 300),
    },
    23,
  );
  pool(
    "WithdrawalExecuted",
    { requestId: bytes32(0x91), amount: 500_000n, offRamp: OFFRAMP },
    24,
  );
  e.push(transfer(POOL, OFFRAMP, 500_000n, at(24)));
  e.push(
    tokenEvent(
      "OffRampBurn",
      {
        pool: POOL,
        holder: OFFRAMP,
        amount: 500_000n,
        ref: bytes32(0x73),
      },
      at(24),
    ),
  );
  pool(
    "WithdrawalRequested",
    {
      requestId: bytes32(0x92),
      amount: 300_000n,
      accountRef: bytes32(0xac),
      executableAt: BigInt(T0 + 25 * 6 * 3_600 + 300),
    },
    25,
  );
  pool(
    "WithdrawalCancelled",
    { requestId: bytes32(0x92), signer: SUPERVISOR },
    26,
  );

  // Delayed changes: one executed, one cancelled.
  gov(
    "ChangeProposed",
    {
      changeId: bytes32(0xc1),
      kind: 4n,
      payload: `0x${"00".repeat(31)}01`,
      executableAt: BigInt(T0 + 27 * 6 * 3_600 + 259_200),
    },
    27,
  );
  gov(
    "ApprovalUsed",
    { signer: MANAGER, action: 1n, subject: bytes32(0xc1), nonce: 1n },
    27,
  );
  gov("ChangeExecuted", { changeId: bytes32(0xc1) }, 40);
  gov(
    "ChangeProposed",
    {
      changeId: bytes32(0xc2),
      kind: 1n,
      payload: `0x${"00".repeat(31)}02`,
      executableAt: BigInt(T0 + 41 * 6 * 3_600 + 259_200),
    },
    41,
  );
  gov("ChangeCancelled", { changeId: bytes32(0xc2), by: MANAGER }, 42);

  // Signer changes and a recovery.
  // Still pending when the recovery executes, so it becomes stale.
  gov(
    "ChangeProposed",
    {
      changeId: bytes32(0xc3),
      kind: 0n,
      payload: `0x${"00".repeat(31)}03`,
      executableAt: BigInt(T0 + 43 * 6 * 3_600 + 259_200),
    },
    43,
  );
  gov("SignerRemoved", { account: OFFICER, role: 1n }, 43);
  gov(
    "RecoveryProposed",
    { recoveryId: bytes32(0xd1), executableAt: BigInt(T0 + 604_800) },
    44,
  );
  gov("SignerRemoved", { account: MANAGER, role: 2n }, 60);
  gov("SignerRegistered", { account: NEWBIE, role: 2n }, 60);
  gov("RecoveryExecuted", { recoveryId: bytes32(0xd1) }, 60);

  // Pause, global pause and unpause.
  pool("PoolPaused", { by: STRANGER }, 61);
  e.push(factoryEvent("GlobalPaused", { by: STRANGER }, at(62)));
  pool("PoolUnpaused", { by: STRANGER }, 63);
  e.push(factoryEvent("GlobalUnpaused", { by: STRANGER }, at(64)));

  // Factory log events and attestations.
  e.push(
    factoryEvent(
      "ScoreConsumed",
      { digest: bytes32(0x61), nonce: 9n, pool: POOL },
      at(3),
    ),
  );
  e.push(factoryEvent("LoanIdConsumed", { loanId: loanA, pool: POOL }, at(3)));
  e.push(
    attestationEvent(
      "AttestationRecorded",
      {
        id: bytes32(0x51),
        applicationRef: loanA,
        commitment: bytes32(0x52),
        periodEnd: 1_800_000_000n,
        verifierKind: 2n,
      },
      at(3),
    ),
  );

  // A second pool, so that two pools interleave.
  e.push(
    poolCreated({
      ...at(65),
      pool: OTHER_POOL,
      gov: OTHER_GOV,
      ref: bytes32(0x12),
    }),
  );
  e.push(transfer(ZERO, OTHER_POOL, 1_000n, at(66)));
  e.push(
    poolEvent(
      "Funded",
      { amount: 1_000n, ref: bytes32(0xf1) },
      { ...at(66), pool: OTHER_POOL },
    ),
  );

  // Level 1 books: a loan raised, run and closed, and an invoice whose
  // position is claimed. Chain A watches the books at the zero address.
  const book = (
    contract: string,
    name: string,
    p: Record<string, unknown>,
    block: number,
  ) =>
    e.push({
      contract,
      event: name,
      params: p,
      srcAddress: ZERO,
      block: { number: block, timestamp: T0 + block * 6 * 3_600 },
    });
  const L1 = bytes32(0xd1);
  book(
    "DirectLoanBook",
    "LoanCreated",
    {
      id: L1,
      borrower: STRANGER,
      principal: 1_000n,
      termMonths: 6n,
      fundingEnds: 1_800_000_000n,
    },
    70,
  );
  book(
    "DirectLoanBook",
    "RateSet",
    { id: L1, lender: FEE, aprBps: 900n, totalDue: 1_050n },
    71,
  );
  book(
    "DirectLoanBook",
    "Funded",
    { id: L1, lender: FEE, amount: 1_000n, funded: 1_000n },
    71,
  );
  book(
    "DirectLoanBook",
    "Activated",
    { id: L1, borrower: STRANGER, principal: 1_000n },
    72,
  );
  book(
    "DirectLoanBook",
    "Repaid",
    { id: L1, payer: STRANGER, amount: 1_050n, repaid: 1_050n },
    73,
  );
  book("DirectLoanBook", "Closed", { id: L1 }, 74);
  book(
    "InvoiceBook",
    "InvoiceCreated",
    {
      id: L1,
      borrower: STRANGER,
      advance: 800n,
      totalDue: 820n,
      aprBps: 1800n,
      termDays: 30n,
      fundingEnds: 1_800_000_000n,
    },
    70,
  );
  book(
    "InvoiceBook",
    "Funded",
    { id: L1, lender: FEE, tokenId: 1n, amount: 800n, funded: 800n },
    71,
  );
  book(
    "InvoiceBook",
    "Claimed",
    { tokenId: 1n, holder: FEE, amount: 820n },
    75,
  );

  // Real logs carry their own index within the block; give each event one so
  // entity ids do not depend on how a batch is cut.
  const seen = new Map<number, number>();
  return [...e]
    .sort((a, b) => blockOf(a) - blockOf(b))
    .map((item) => {
      const n = seen.get(blockOf(item)) ?? 0;
      seen.set(blockOf(item), n + 1);
      return { ...item, logIndex: n };
    });
}

const entityNames = [
  ...readFileSync(new URL("../schema.graphql", import.meta.url), "utf8")
    .replace(/#.*$/gm, "")
    .matchAll(/^type\s+(\w+)\s*\{/gm),
].map((m) => m[1] as string);

type Row = { id: string };
type Table = { getAll: () => Promise<Row[]> };

async function snapshot(indexer: Indexer): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {};
  for (const name of entityNames) {
    const table = (indexer as unknown as Record<string, Table>)[name];
    if (!table) throw new Error(`no entity table for ${name}`);
    out[name] = (await table.getAll()).sort((a, b) => a.id.localeCompare(b.id));
  }
  return out;
}

describe("replay determinism", () => {
  const events = realisticEvents();

  it("covers every entity with at least one row", async () => {
    const indexer = createTestIndexer();
    await run(indexer, events);
    const tables = await snapshot(indexer);
    const empty = entityNames.filter((n) => tables[n]?.length === 0);
    expect(empty).toEqual([]);
    // The days of the run really differ, so snapshots are not a single row.
    const days = new Set(
      (tables.PoolDailySnapshot ?? []).map((r) => r.id.split("-").pop()),
    );
    expect(days.size).toBeGreaterThan(3);
    const statuses = (tables.PendingChange ?? []).map(
      (r) => (r as unknown as { status: string }).status,
    );
    expect(statuses).toContain("stale");
  });

  it("gives identical entities for the same events in two fresh indexers", async () => {
    const first = createTestIndexer();
    const second = createTestIndexer();
    await run(first, events);
    await run(second, events);
    expect(await snapshot(second)).toEqual(await snapshot(first));
  });

  it("gives the same entities for one batch and for block-ordered chunks", async () => {
    const whole = createTestIndexer();
    await run(whole, events);

    const chunked = createTestIndexer();
    const blocks = [...new Set(events.map(blockOf))].sort((a, b) => a - b);
    const cuts = [20, 41, 62];
    let from = 0;
    for (const cut of [...cuts, Number.POSITIVE_INFINITY]) {
      const chunk = events.filter(
        (i) => blockOf(i) > from && blockOf(i) <= cut,
      );
      if (chunk.length > 0) await run(chunked, chunk);
      from = cut;
    }
    expect(blocks.length).toBeGreaterThan(cuts.length);
    expect(await snapshot(chunked)).toEqual(await snapshot(whole));
  });
});
