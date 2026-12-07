import { readFileSync } from "node:fs";
import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import { bytes32, CHAIN_B, type Item, run, T0 } from "./helpers.ts";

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

describe("direct loan book", () => {
  it("follows a loan from raising to closed", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        direct("LoanCreated", {
          id: ID,
          borrower: BORROWER,
          principal: 1_000n,
          totalDue: 1_050n,
          aprBps: 2400n,
          termWeeks: 4n,
          fundingEnds: 1_800_000_000n,
        }),
        direct("Funded", {
          id: ID,
          lender: LENDER,
          amount: 600n,
          funded: 600n,
        }),
        direct("Funded", {
          id: ID,
          lender: LENDER,
          amount: 400n,
          funded: 1_000n,
        }),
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
    const loan = await indexer.BookLoan.getOrThrow(
      `${CHAIN_B}-${DIRECT}-${ID}`,
    );
    expect(loan).toMatchObject({
      book: "direct",
      borrower: BORROWER,
      status: "closed",
      principal: 1_000n,
      funded: 1_000n,
      repaid: 1_050n,
      lenderCount: 2,
      termDays: 28,
      aprBps: 2400,
    });
    const kinds = (await indexer.BookEvent.getAll())
      .filter((row) => row.book === "direct")
      .map((row) => row.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "created",
        "funded",
        "activated",
        "repaid",
        "closed",
      ]),
    );
  });

  it("marks a default with what was paid", async () => {
    const indexer = createTestIndexer();
    await run(
      indexer,
      [
        direct("LoanCreated", {
          id: ID,
          borrower: BORROWER,
          principal: 1_000n,
          totalDue: 1_050n,
          aprBps: 2400n,
          termWeeks: 4n,
          fundingEnds: 1_800_000_000n,
        }),
        direct("Defaulted", { id: ID, repaid: 300n, totalDue: 1_050n }),
      ],
      CHAIN_B,
    );
    expect(
      await indexer.BookLoan.getOrThrow(`${CHAIN_B}-${DIRECT}-${ID}`),
    ).toMatchObject({ status: "defaulted", repaid: 300n });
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
