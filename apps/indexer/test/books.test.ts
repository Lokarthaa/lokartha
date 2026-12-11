import { readFileSync } from "node:fs";
import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  bytes32,
  CHAIN_B,
  type Indexer,
  type Item,
  run,
  T0,
} from "./helpers.ts";

// The books only index their deployed addresses.
const deployment = JSON.parse(
  readFileSync(
    new URL("../../../contracts/deployments/84532.json", import.meta.url),
    "utf8",
  ),
) as { directLoanBook: string; invoiceBook: string };
const DIRECT = deployment.directLoanBook.toLowerCase();
const INVOICE = deployment.invoiceBook.toLowerCase();
const BORROWER = "0x00000000000000000000000000000000000e00b0";
const LENDER = "0x00000000000000000000000000000000000e00a1";
const ID = bytes32(0x77);

let log = 0;
const ev =
  (contract: string, src: string) =>
  (event: string, params: Record<string, unknown>, ts = T0): Item => ({
    contract,
    event,
    params,
    srcAddress: src,
    logIndex: log++,
    block: { number: 10 + log, timestamp: ts },
  });
const direct = ev("DirectLoanBook", DIRECT);
const invoice = ev("InvoiceBook", INVOICE);

const OTHER = "0x00000000000000000000000000000000000e00a2";
const created = (id = ID) =>
  direct("LoanCreated", {
    id,
    borrower: BORROWER,
    principal: 1_000n,
    termMonths: 6n,
    fundingEnds: 1_800_000_000n,
  });
const rateSet = (lender = LENDER, id = ID) =>
  direct("RateSet", { id, lender, aprBps: 900n, totalDue: 1_050n });
const funded = (lender: string, amount: bigint, total: bigint) =>
  direct("Funded", { id: ID, lender, amount, funded: total });
const loanOf = (indexer: Indexer) =>
  indexer.BookLoan.getOrThrow(`${CHAIN_B}-${DIRECT}-${ID}`);

describe("direct loan book", () => {
  it("follows a loan from raising to closed", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        created(),
        rateSet(),
        funded(LENDER, 600n, 600n),
        funded(OTHER, 400n, 1_000n),
        direct("Activated", { id: ID, borrower: BORROWER, principal: 1_000n }),
        direct("Repaid", {
          id: ID,
          payer: BORROWER,
          amount: 1_050n,
          repaid: 1_050n,
        }),
        direct("Closed", { id: ID }),
      ],
      CHAIN_B,
    );
    expect(await loanOf(indexer)).toMatchObject({
      book: "direct",
      borrower: BORROWER,
      status: "closed",
      principal: 1_000n,
      funded: 1_000n,
      repaid: 1_050n,
      lenderCount: 2,
      termDays: 180,
      aprBps: 900,
      totalDue: 1_050n,
      rateSetBy: LENDER,
    });
    const kinds = (await indexer.BookEvent.getAll())
      .filter((row) => row.book === "direct")
      .map((row) => row.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "created",
        "rate",
        "funded",
        "activated",
        "repaid",
        "closed",
      ]),
    );
  });

  it("leaves the rate and total due null until a lender sets them", async () => {
    const indexer = createTestIndexer();
    await run(indexer, [created()], CHAIN_B);
    const loan = await loanOf(indexer);
    expect(loan).toMatchObject({ status: "open", termDays: 180 });
    expect(loan.aprBps).toBeUndefined();
    expect(loan.totalDue).toBeUndefined();
    expect(loan.rateSetBy).toBeUndefined();
  });

  it("takes the rate and total due from the first funding", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [created(), rateSet(), funded(LENDER, 600n, 600n)],
      CHAIN_B,
    );
    expect(await loanOf(indexer)).toMatchObject({
      aprBps: 900,
      totalDue: 1_050n,
      rateSetBy: LENDER,
      funded: 600n,
    });
    const rate = (await indexer.BookEvent.getAll()).find(
      (row) => row.kind === "rate",
    );
    expect(rate).toMatchObject({
      loan_id: `${CHAIN_B}-${DIRECT}-${ID}`,
      account: LENDER,
      amount: 1_050n,
    });
  });

  it("keeps the first rate when a second lender funds", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        created(),
        rateSet(),
        funded(LENDER, 600n, 600n),
        funded(OTHER, 400n, 1_000n),
      ],
      CHAIN_B,
    );
    expect(await loanOf(indexer)).toMatchObject({
      aprBps: 900,
      totalDue: 1_050n,
      rateSetBy: LENDER,
      lenderCount: 2,
    });
    const rates = (await indexer.BookEvent.getAll()).filter(
      (row) => row.kind === "rate",
    );
    expect(rates).toHaveLength(1);
  });

  it("ignores a second RateSet for a loan that already has a rate", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        created(),
        rateSet(),
        direct("RateSet", {
          id: ID,
          lender: OTHER,
          aprBps: 1_200n,
          totalDue: 1_100n,
        }),
      ],
      CHAIN_B,
    );
    expect(await loanOf(indexer)).toMatchObject({
      aprBps: 900,
      totalDue: 1_050n,
      rateSetBy: LENDER,
    });
  });

  it("marks a default with what was paid", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        created(),
        rateSet(),
        direct("Defaulted", { id: ID, repaid: 300n, totalDue: 1_050n }),
      ],
      CHAIN_B,
    );
    expect(await loanOf(indexer)).toMatchObject({
      status: "defaulted",
      repaid: 300n,
    });
  });
});

describe("invoice book", () => {
  it("ties a claim back to its invoice through the position", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        invoice("InvoiceCreated", {
          id: ID,
          borrower: BORROWER,
          advance: 8_000n,
          totalDue: 8_200n,
          aprBps: 1800n,
          termDays: 30n,
          fundingEnds: 1_800_000_000n,
        }),
        invoice("Funded", {
          id: ID,
          lender: LENDER,
          tokenId: 5n,
          amount: 8_000n,
          funded: 8_000n,
        }),
        invoice("Activated", {
          id: ID,
          borrower: BORROWER,
          advance: 8_000n,
          dueAt: 1_900_000_000n,
        }),
        invoice("Claimed", { tokenId: 5n, holder: LENDER, amount: 8_200n }),
      ],
      CHAIN_B,
    );
    const key = `${CHAIN_B}-${INVOICE}-${ID}`;
    expect(await indexer.BookLoan.getOrThrow(key)).toMatchObject({
      book: "invoice",
      status: "active",
      termDays: 30,
      dueAt: 1_900_000_000n,
    });
    const claim = (await indexer.BookEvent.getAll()).find(
      (row) => row.kind === "claimed",
    );
    expect(claim).toMatchObject({ loan_id: key, tokenId: 5n, amount: 8_200n });
  });
});
