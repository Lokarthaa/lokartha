import { describe, expect, it } from "vitest";
import { bookHistory, bookLoanKey } from "./envio";

const reply = (body: unknown, status = 200) =>
  (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

describe("envio", () => {
  it("builds the indexer's loan id, lower case", () => {
    expect(bookLoanKey(84532, "0xAbC", "0xDEF")).toBe("84532-0xabc-0xdef");
  });

  it("reads a loan's record and events, in Rupiah", async () => {
    const history = await bookHistory(
      "https://indexer.test/v1/graphql",
      "k",
      reply({
        data: {
          BookLoan_by_pk: {
            status: "active",
            principal: "500000000",
            funded: "500000000",
            repaid: "0",
            lenderCount: 2,
          },
          BookEvent: [
            {
              kind: "funded",
              amount: "300000000",
              account: "0x1",
              blockNumber: "10",
              timestamp: "1765000000",
            },
            {
              kind: "activated",
              amount: null,
              account: null,
              blockNumber: 11,
              timestamp: 1765000100,
            },
          ],
        },
      }),
    );
    expect(history.record).toEqual({
      status: "active",
      principal: 5_000_000,
      funded: 5_000_000,
      repaid: 0,
      lenderCount: 2,
    });
    expect(
      history.events.map((e) => [e.kind, e.amount, e.blockNumber]),
    ).toEqual([
      ["funded", 3_000_000, 10],
      ["activated", null, 11],
    ]);
    expect(history.events[0]?.at).toBe(
      new Date(1765000000 * 1000).toISOString(),
    );
  });

  it("fails loudly on an error, so the caller can hide the record", async () => {
    await expect(
      bookHistory("https://indexer.test", "k", reply({ errors: [{}] })),
    ).rejects.toThrow();
    await expect(
      bookHistory("https://indexer.test", "k", reply({}, 503)),
    ).rejects.toThrow();
  });
});
