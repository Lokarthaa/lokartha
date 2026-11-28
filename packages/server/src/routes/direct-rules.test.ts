/**
 * The rest of the merged PRD: lender identity, the 7 day funding window, buyer
 * confirmation and payment of an invoice, virtual accounts, extra evidence for
 * grade B, and the metrics to measure.
 */
import {
  addDaysIso,
  isoDay,
  type PersonaId,
  sampleInvoice,
  signInvoiceProof,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { directLoans, walletTransfers } from "../db/schema";
import { NotFound } from "../errors";
import { simulateInvoicePayment } from "../services/direct-buyer";
import { ADMIN_DID, type TestApp, testApp, testConfig } from "../test/app";
import { TEST_NOW_MS, TEST_NOW_S } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
  holderName,
  sample,
  stubProviders,
  xenditWebhook,
} from "../test/direct";
import { DEV_KEYS, signProof } from "../test/proofs";

let t: TestApp;
beforeAll(async () => {
  t = await testApp(DIRECT_OVERRIDES);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const OWNER = "did:privy:owner";
const LENDER = "did:privy:lender";
const BUYER = "did:privy:buyer";
const DAY_MS = 86_400_000;

const call = async (
  did: string,
  method: string,
  path: string,
  body?: unknown,
) => {
  const response = await t.call(did, method, path, body);
  return [response.status, (await response.json()) as Answer] as const;
};

/** The fields these tests read from any of the answers. */
interface Answer {
  id: string;
  status: string;
  rejectReason: string | null;
  fundingEndsAt: string | null;
  path: string;
  mine: boolean;
  owed: number;
  amount: number;
  qrString: string | null;
  bank: string | null;
  accountNumber: string | null;
  balance: number;
  totalDue: number;
  outstanding: number;
  invoiceAmount: number;
  sellerName: string;
  open: Answer[];
  borrowing: Answer[];
  transfers: Array<{ id: string; status: string; bank: string | null }>;
}

const wallet = async (did: string) => (await call(did, "GET", "/wallet"))[1];
const overview = async (did: string) =>
  (await call(did, "GET", "/direct-loans"))[1];
const fund = (did: string, id: string, amount: number) =>
  call(did, "POST", `/direct-loans/${id}/fund`, {
    amount,
    riskAccepted: true,
  });
const accept = (id: string, did = OWNER) =>
  call(did, "POST", `/direct-loans/${id}/accept`, { accept: true });

/** A scored request: a cash-flow loan, or an invoice when `invoice` is set. */
async function scored(
  options: {
    shop?: PersonaId;
    invoice?: boolean;
    qris?: boolean;
    /** Keep only the last days of QRIS sales. */
    qrisDays?: number;
  } = {},
) {
  const shop = options.shop ?? "warung_qris_lancar";
  await demoIdentity(t, OWNER);
  const [, loan] = await call(
    OWNER,
    "POST",
    "/direct-loans",
    options.invoice
      ? { product: "invoice", businessName: "Kafe Senja", purpose: "Bahan" }
      : {
          businessName: "Warung",
          purpose: "Stok",
          amount: 5_000_000,
          tenorDays: 28,
        },
  );
  const [, binding] = await call(
    OWNER,
    "GET",
    `/direct-loans/${loan.id}/demo/binding`,
  );
  const refs = binding as unknown as {
    applicationRef: string;
    applicantRef: string;
  };
  const persona = sample(shop);
  const at = { timestampS: TEST_NOW_S - 60 };
  const [status, result] = await call(
    OWNER,
    "POST",
    `/direct-loans/${loan.id}/demo/proof`,
    {
      dataConsent: true,
      proof: await signProof(persona, "bank", refs, at),
      creditProof: await signProof(persona, "ideb", refs, at),
      ...(options.qris !== false && persona.qris
        ? {
            qrisProof: await signProof(persona, "qris", refs, {
              ...at,
              payload: {
                ...persona.qris,
                settlements: persona.qris.settlements.filter(
                  (row) =>
                    row.date >=
                    addDaysIso(
                      persona.statement.periodEnd,
                      -(options.qrisDays ?? 400),
                    ),
                ),
              },
            }),
          }
        : {}),
      ...(options.invoice
        ? {
            invoiceProof: await signInvoiceProof({
              url: "http://localhost:4100/bank/api/connected-proofs",
              payload: sampleInvoice({
                sample: "faktur_lancar",
                sellerName: holderName(shop),
                today: isoDay(TEST_NOW_MS),
                serial: refs.applicationRef,
              }),
              binding: refs,
              ...at,
              privateKey: DEV_KEYS.bank,
            }),
          }
        : {}),
    },
  );
  expect(status).toBe(200);
  return result;
}

async function listed() {
  const loan = await scored();
  const [, open] = await accept(loan.id);
  return open;
}

describe("a lender's identity", () => {
  it("is checked before they can fund", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 1_000_000);
    expect(await fund(LENDER, loan.id, 1_000_000)).toEqual([
      409,
      { error: "EKYC_REQUIRED" },
    ]);
    await demoIdentity(t, LENDER);
    expect((await fund(LENDER, loan.id, 1_000_000))[0]).toBe(200);
  });
});

describe("the 7 day funding window", () => {
  /** Moves the listing back by `days`. */
  const aged = (id: string, days: number) =>
    t.admin
      .update(directLoans)
      .set({ listedAt: new Date(TEST_NOW_MS - days * DAY_MS) })
      .where(eq(directLoans.id, id));

  it("is shown on a listed request", async () => {
    const loan = await listed();
    expect(loan.fundingEndsAt).toBe(isoDay(TEST_NOW_MS + 7 * DAY_MS));
  });

  it("keeps a request open on the seventh day", async () => {
    const loan = await listed();
    await aged(loan.id, 7);
    expect((await overview(LENDER)).open).toHaveLength(1);
  });

  it("closes it afterwards and returns every share, once", async () => {
    const loan = await listed();
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 1_000_000);
    await fund(LENDER, loan.id, 1_000_000);
    await aged(loan.id, 8);
    expect((await overview(LENDER)).open).toEqual([]);
    expect((await overview(OWNER)).borrowing[0]).toMatchObject({
      status: "cancelled",
      rejectReason: "UNFILLED",
    });
    expect((await wallet(LENDER)).balance).toBe(1_000_000);
  });

  it("takes no money after it ends", async () => {
    const loan = await listed();
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 1_000_000);
    await aged(loan.id, 8);
    expect(await fund(LENDER, loan.id, 1_000_000)).toEqual([
      409,
      { error: "LOAN_NOT_OPEN" },
    ]);
    expect((await wallet(LENDER)).balance).toBe(1_000_000);
    expect((await overview(OWNER)).borrowing[0]?.status).toBe("cancelled");
  });
});

describe("the QRIS gate (PRD §2.1: six months)", () => {
  it("passes a shop with six months of QRIS sales", async () => {
    expect(await scored()).toMatchObject({ status: "offered" });
  });

  it.each([
    ["shows no QRIS sales", { qris: false }],
    ["has only three months of them", { qrisDays: 90 }],
  ])("refuses a shop that %s", async (_, options) => {
    expect(await scored(options)).toMatchObject({
      status: "rejected",
      rejectReason: "QRIS_REQUIRED",
    });
  });
});

describe("the buyer confirming an invoice", () => {
  /** An invoice whose owner accepted the offer; answers the buyer's link. */
  async function waiting() {
    const loan = await scored({ invoice: true });
    const [, accepted] = await accept(loan.id);
    expect(accepted.status).toBe("confirming");
    const [, link] = await call(
      OWNER,
      "GET",
      `/direct-loans/${loan.id}/buyer-link`,
    );
    const url = new URL(link.path, "http://app");
    expect(url.pathname).toBe("/confirm");
    return {
      id: loan.id,
      token: url.searchParams.get("kode") as string,
    };
  }
  const see = (id: string, token: string, did = BUYER) =>
    call(did, "GET", `/buyer-invoices/${id}?token=${token}`);
  const answer = (id: string, token: string, agree: boolean, did = BUYER) =>
    call(did, "POST", `/buyer-invoices/${id}/answer`, { token, agree });

  it("keeps the request unlisted until then", async () => {
    const { id } = await waiting();
    expect((await overview(LENDER)).open).toEqual([]);
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 1_000_000);
    expect((await fund(LENDER, id, 1_000_000))[1]).toEqual({
      error: "LOAN_NOT_OPEN",
    });
  });

  it("shows the buyer the invoice only with the right link", async () => {
    const { id, token } = await waiting();
    expect((await see(id, token))[1]).toMatchObject({
      status: "waiting",
      sellerName: "Kafe Senja",
      invoiceAmount: 80_000_000,
    });
    expect((await see(id, "0".repeat(64)))[0]).toBe(404);
  });

  it("gives the link to the owner only", async () => {
    const { id } = await waiting();
    expect(
      (await call(BUYER, "GET", `/direct-loans/${id}/buyer-link`))[0],
    ).toBe(404);
  });

  it("lists it once confirmed, and never lets the seller confirm", async () => {
    const { id, token } = await waiting();
    expect(await answer(id, token, true, OWNER)).toEqual([
      409,
      { error: "OWN_LOAN" },
    ]);
    expect((await answer(id, token, true))[1]).toMatchObject({
      status: "confirmed",
      mine: true,
    });
    expect((await overview(LENDER)).open).toHaveLength(1);
    expect(await answer(id, token, true)).toEqual([
      409,
      { error: "LOAN_NOT_OPEN" },
    ]);
  });

  it("refuses the request when the buyer denies it", async () => {
    const { id, token } = await waiting();
    await answer(id, token, false);
    expect((await overview(OWNER)).borrowing[0]).toMatchObject({
      status: "rejected",
      rejectReason: "BUYER_DENIED",
    });
  });

  it("lets nobody mark a payment as made outside test mode", async () => {
    const { id, token } = await waiting();
    await answer(id, token, true);
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 56_000_000);
    await fund(LENDER, id, 56_000_000);
    stubProviders({
      "/v3/payment_requests": {
        payment_request_id: "pr-live",
        status: "REQUIRES_ACTION",
        actions: [
          { descriptor: "VIRTUAL_ACCOUNT_NUMBER", value: "8808999", type: "x" },
        ],
      },
    });
    await call(BUYER, "POST", `/buyer-invoices/${id}/pay`, {
      token,
      bank: "BNI",
    });
    vi.restoreAllMocks();
    const provider = vi.spyOn(globalThis, "fetch");
    await expect(
      simulateInvoicePayment(
        {
          db: t.db,
          config: { ...testConfig, ...DIRECT_OVERRIDES, demoTools: false },
          nowMs: TEST_NOW_MS,
        },
        { loanId: id, token, userId: await t.userId(BUYER) },
      ),
    ).rejects.toBeInstanceOf(NotFound);
    expect(provider).not.toHaveBeenCalled();
  });

  it("pays the loan from the buyer's virtual account, the rest to the seller", async () => {
    const { id, token } = await waiting();
    await answer(id, token, true);
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 56_000_000);
    const [, active] = await fund(LENDER, id, 56_000_000);
    expect(active.status).toBe("active");
    stubProviders({
      "/v3/payment_requests": {
        payment_request_id: "pr-va",
        status: "REQUIRES_ACTION",
        actions: [
          { descriptor: "VIRTUAL_ACCOUNT_NUMBER", value: "8808123", type: "x" },
        ],
      },
    });
    const pay = () =>
      call(BUYER, "POST", `/buyer-invoices/${id}/pay`, { token, bank: "BNI" });
    const [status, va] = await pay();
    expect([status, va]).toMatchObject([
      201,
      { bank: "BNI", accountNumber: "8808123", amount: 80_000_000 },
    ]);
    // Asking again shows the same account instead of opening another.
    expect((await pay())[1].accountNumber).toBe("8808123");
    expect(
      (
        await call(LENDER, "POST", `/buyer-invoices/${id}/pay`, {
          token,
          bank: "BNI",
        })
      )[0],
    ).toBe(404);
    vi.restoreAllMocks();

    const [row] = await t.db.select().from(walletTransfers);
    await xenditWebhook(t, {
      event: "payment.capture",
      data: {
        reference_id: row?.referenceId,
        status: "SUCCEEDED",
        captures: [{ capture_amount: 80_000_000 }],
      },
    });
    expect((await overview(OWNER)).borrowing[0]?.status).toBe("repaid");
    expect((await wallet(OWNER)).balance).toBe(
      56_000_000 + 80_000_000 - active.totalDue,
    );
    expect((await see(id, token))[1]).toMatchObject({ owed: 0 });
  });
});

describe("repaying a loan by virtual account", () => {
  const va = {
    payment_request_id: "pr-va-2",
    status: "REQUIRES_ACTION",
    actions: [
      { descriptor: "VIRTUAL_ACCOUNT_NUMBER", value: "3816000", type: "x" },
    ],
  };

  it("answers the account to transfer to, and refuses unknown banks", async () => {
    const loan = await listed();
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 5_000_000);
    await fund(LENDER, loan.id, 5_000_000);
    stubProviders({ "/v3/payment_requests": va });
    const pay = (bank: string) =>
      call(OWNER, "POST", `/direct-loans/${loan.id}/payments/qris`, {
        amount: 100_000,
        bank,
      });
    expect(await pay("BCA")).toMatchObject([
      201,
      { bank: "BCA", accountNumber: "3816000", qrString: null },
    ]);
    expect((await pay("XYZ"))[0]).toBe(400);
  });
});

describe("metrics to measure (PRD §10)", () => {
  it("counts what happened, for admins only", async () => {
    const loan = await listed();
    await demoIdentity(t, LENDER);
    await giveMoney(t, LENDER, 5_000_000);
    await fund(LENDER, loan.id, 5_000_000);
    expect((await call(OWNER, "GET", "/direct-metrics"))[0]).toBe(404);
    const [status, body] = await call(ADMIN_DID, "GET", "/direct-metrics");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      scored: 1,
      passed: 1,
      listed: 1,
      filledInTime: 1,
      disbursed: 1,
      defaulted: 0,
    });
  });
});
