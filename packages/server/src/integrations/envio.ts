/**
 * Reads the Envio indexer (apps/indexer) over its public GraphQL endpoint: the
 * DirectLoanBook / InvoiceBook record of one loan and its events, in order.
 * Read only; a slow or missing indexer never blocks a page.
 */

/** MockIDRX has two decimals: Rp1 is 100 units. */
const UNITS_PER_RUPIAH = 100n;
const TIMEOUT_MS = 5_000;

export interface BookRecord {
  status: string;
  principal: number;
  funded: number;
  repaid: number;
  lenderCount: number;
}

export interface BookHistoryEvent {
  kind: string;
  /** Rupiah; null for events without an amount. */
  amount: number | null;
  account: string | null;
  blockNumber: number;
  /** ISO time of the block. */
  at: string;
}

export interface BookHistory {
  record: BookRecord | null;
  events: BookHistoryEvent[];
}

/** The indexer's id of a book loan, as apps/indexer/src/handlers/Books.ts builds it. */
export const bookLoanKey = (
  chainId: number,
  bookAddress: string,
  loanId: string,
): string => `${chainId}-${bookAddress.toLowerCase()}-${loanId.toLowerCase()}`;

const QUERY = `query History($id: String!) {
  BookLoan_by_pk(id: $id) { status principal funded repaid lenderCount }
  BookEvent(where: { loan_id: { _eq: $id } }, order_by: [{ blockNumber: asc }, { id: asc }], limit: 200) {
    kind amount account blockNumber timestamp
  }
}`;

const rupiah = (units: string | number | null | undefined): number | null => {
  if (units === null || units === undefined) return null;
  try {
    return Number(BigInt(units) / UNITS_PER_RUPIAH);
  } catch {
    return null;
  }
};

export async function bookHistory(
  url: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BookHistory> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { id: key } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`envio responded ${response.status}`);
  const body = (await response.json()) as {
    data?: {
      BookLoan_by_pk?: {
        status: string;
        principal: string;
        funded: string;
        repaid: string;
        lenderCount: number;
      } | null;
      BookEvent?: Array<{
        kind: string;
        amount: string | null;
        account: string | null;
        blockNumber: string | number;
        timestamp: string | number;
      }>;
    };
    errors?: unknown[];
  };
  if (!body.data || body.errors?.length) {
    throw new Error("envio returned errors");
  }
  const row = body.data.BookLoan_by_pk;
  return {
    record: row
      ? {
          status: row.status,
          principal: rupiah(row.principal) ?? 0,
          funded: rupiah(row.funded) ?? 0,
          repaid: rupiah(row.repaid) ?? 0,
          lenderCount: row.lenderCount,
        }
      : null,
    events: (body.data.BookEvent ?? []).map((event) => ({
      kind: event.kind,
      amount: rupiah(event.amount),
      account: event.account,
      blockNumber: Number(event.blockNumber),
      at: new Date(Number(event.timestamp) * 1000).toISOString(),
    })),
  };
}
