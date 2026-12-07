/** Level 2: financing an invoice (PRD §6.2), from request to repayment. */
import {
  addDaysIso,
  type InvoiceSampleId,
  isoDay,
  sampleInvoice,
  signInvoiceProof,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { directInvoices } from "../db/schema";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS, TEST_NOW_S } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  giveMoney,
  holderName,
  sample,
} from "../test/direct";
import { DEV_KEYS, signProof } from "../test/proofs";
import { proofOutcome, RECLAIM_TEST } from "../test/reclaim";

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

const TODAY = isoDay(TEST_NOW_MS);
const OWNER = "did:privy:cafe";
const ALICE = "did:privy:alice";
const BOB = "did:privy:bob";

/** The fields these tests read from any of the answers. */
interface Body {
  id: string;
  status: string;
  totalDue: number;
  lenderDue: number;
  balance: number;
  installments: unknown[];
  open: Array<{ invoice: { buyerName: string } }>;
  borrowing: unknown[];
  path: string;
  applicationRef: string;
  applicantRef: string;
}
const call = async (
  did: string,
  method: string,
  path: string,
  body?: unknown,
) => {
  const response = await t.call(did, method, path, body);
  return [response.status, (await response.json()) as Body] as const;
};

async function request(did = OWNER) {
  await call(did, "POST", "/identity/demo", {});
  const [status, loan] = await call(did, "POST", "/direct-loans", {
    product: "invoice",
    businessName: "Kafe Senja",
    purpose: "Beli bahan baku",
  });
  expect(status).toBe(201);
  const [, binding] = await call(
    did,
    "GET",
    `/direct-loans/${loan.id}/demo/binding`,
  );
  return {
    id: loan.id as string,
    loan,
    binding: binding as { applicationRef: string; applicantRef: string },
  };
}

async function proofs(
  binding: { applicationRef: string; applicantRef: string },
  options: { sample?: InvoiceSampleId; serial?: string } = {},
) {
  const persona = sample("warung_qris_lancar");
  const at = { timestampS: TEST_NOW_S - 60 };
  return {
    proof: await signProof(persona, "bank", binding, at),
    creditProof: await signProof(persona, "ideb", binding, at),
    qrisProof: await signProof(persona, "qris", binding, at),
    invoiceProof: await signInvoiceProof({
      url: "http://localhost:4100/bank/api/dev-proof",
      payload: sampleInvoice({
        sample: options.sample ?? "faktur_lancar",
        sellerName: holderName(),
        today: TODAY,
        serial: options.serial ?? binding.applicationRef,
      }),
      binding,
      ...at,
      privateKey: DEV_KEYS.bank,
    }),
  };
}

/** Sends the proofs with the borrower's permission to read them. */
const send = (did: string, id: string, body: object) =>
  call(did, "POST", `/direct-loans/${id}/demo/proof`, {
    dataConsent: true,
    ...body,
  });
const accept = (did: string, id: string) =>
  call(did, "POST", `/direct-loans/${id}/accept`, { accept: true });
const fund = async (did: string, id: string, amount: number) => {
  await call(did, "POST", "/identity/demo", {});
  return call(did, "POST", `/direct-loans/${id}/fund`, {
    amount,
    riskAccepted: true,
  });
};
/** The buyer opens the seller's link and confirms the invoice. */
async function confirmed(id: string, owner = OWNER) {
  const [, link] = await call(owner, "GET", `/direct-loans/${id}/buyer-link`);
  const token = new URL(link.path as string, "http://app").searchParams.get(
    "kode",
  );
  await call("did:privy:buyer", "POST", `/buyer-invoices/${id}/answer`, {
    token,
    agree: true,
  });
}
/** A scored invoice request, listed for lenders. */
async function listed() {
  const made = await request();
  const [status] = await send(OWNER, made.id, await proofs(made.binding));
  expect(status).toBe(200);
  await accept(OWNER, made.id);
  await confirmed(made.id);
  const [, overviewNow] = await call(OWNER, "GET", "/direct-loans");
  return { ...made, loan: overviewNow.borrowing[0] as unknown as Body };
}

const overview = async (did: string) =>
  (await call(did, "GET", "/direct-loans"))[1];
const saldo = async (did: string) =>
  (await call(did, "GET", "/wallet"))[1].balance as number;

describe("asking to finance an invoice", () => {
  it("needs no amount or term: the invoice sets both", async () => {
    const { loan } = await request();
    expect(loan).toMatchObject({
      product: "invoice",
      status: "verifying",
      amount: 0,
      invoice: null,
    });
  });

  it("still needs them for a cash-flow loan", async () => {
    await call(OWNER, "POST", "/identity/demo", {});
    const [status] = await call(OWNER, "POST", "/direct-loans", {
      businessName: "Kafe",
      purpose: "Stok",
    });
    expect(status).toBe(400);
  });

  it("is closed while there is no way to check an invoice for real", async () => {
    // No sample sources, and Builder has no e-Faktur provider.
    const own = await testApp({
      ...DIRECT_OVERRIDES,
      demoTools: false,
      demoIncome: false,
      integrations: {
        ...DIRECT_OVERRIDES.integrations,
        reclaim: {
          ...DIRECT_OVERRIDES.integrations.reclaim,
          providers: { bank: "prov-bank", qris: "prov-qris" },
        },
      },
    });
    const response = await own.call(OWNER, "POST", "/direct-loans", {
      product: "invoice",
      businessName: "Kafe",
      purpose: "Stok",
    });
    expect([response.status, await response.json()]).toEqual([
      409,
      { error: "PROOF_PROVIDER_DISABLED" },
    ]);
    await own.close();
  });

  it("opens once Builder can check the bank and the e-Faktur invoice", async () => {
    const own = await testApp({
      ...DIRECT_OVERRIDES,
      demoTools: false,
      demoIncome: false,
    });
    const response = await own.call(OWNER, "POST", "/direct-loans", {
      product: "invoice",
      businessName: "Kafe",
      purpose: "Stok",
    });
    expect(await response.json()).not.toEqual({
      error: "PROOF_PROVIDER_DISABLED",
    });
    await own.close();
  });
});

describe("checking the invoice", () => {
  it("lists 70% of a sound invoice, due when the invoice is", async () => {
    const { loan } = await listed();
    expect(loan).toMatchObject({
      status: "open",
      amount: 56_000_000,
      tenorDays: 45,
      invoice: {
        buyerName: "PT Sinar Ritel Nusantara",
        amount: 80_000_000,
        dueDate: addDaysIso(TODAY, 45),
        buyerPayments: 3,
      },
    });
    expect(loan.totalDue).toBeGreaterThan(56_000_000);
  });

  it("holds an offered invoice against a second request", async () => {
    const first = await request();
    await send(OWNER, first.id, await proofs(first.binding, { serial: "x" }));
    const second = await request("did:privy:other-cafe");
    expect(
      await send(
        "did:privy:other-cafe",
        second.id,
        await proofs(second.binding, { serial: "x" }),
      ),
    ).toEqual([409, { error: "PROOF_REUSED" }]);
  });

  it("shows lenders the buyer, never the invoice number or the owner", async () => {
    await listed();
    const [row] = (await overview(ALICE)).open;
    expect(row?.invoice.buyerName).toBe("PT Sinar Ritel Nusantara");
    expect(JSON.stringify(row)).not.toMatch(/010\.000|npwp|hmac|did:privy/i);
  });

  it.each([
    ["faktur_lunas", "INVOICE_PAID"],
    ["faktur_pembeli_baru", "BUYER_UNPROVEN"],
    ["faktur_mepet", "INVOICE_TERM"],
    ["faktur_kecil", "BELOW_MINIMUM"],
  ] as const)("refuses %s", async (sample, rejectReason) => {
    const made = await request();
    const [status, loan] = await send(
      OWNER,
      made.id,
      await proofs(made.binding, { sample }),
    );
    expect(status).toBe(200);
    expect(loan).toMatchObject({ status: "rejected", rejectReason });
  });

  it("does not take a Builder-shaped invoice from a request body", async () => {
    const made = await request();
    const sent = await proofs(made.binding);
    // Claims `proofValid` itself: only the Builder webhook may vouch for that.
    const forged = proofOutcome({
      providerId: RECLAIM_TEST.providers.invoice,
      ...made.binding,
      data: JSON.stringify(
        sampleInvoice({
          sample: "faktur_lancar",
          sellerName: holderName(),
          today: TODAY,
          serial: made.binding.applicationRef,
        }),
      ),
    });
    const [status] = await send(OWNER, made.id, {
      ...sent,
      invoiceProof: forged,
    });
    expect(status).toBe(422);
    const [, overview] = await call(OWNER, "GET", "/direct-loans");
    expect(overview.borrowing).toEqual([
      expect.objectContaining({ id: made.id, status: "verifying" }),
    ]);
  });

  it("asks for the invoice when only the statement is sent", async () => {
    const made = await request();
    const { proof } = await proofs(made.binding);
    expect(await send(OWNER, made.id, { proof })).toEqual([
      422,
      { error: "INVOICE_REQUIRED" },
    ]);
  });

  it("refuses an invoice proof made for another request", async () => {
    const mine = await request();
    const other = await request("did:privy:other-cafe");
    const body = {
      ...(await proofs(mine.binding)),
      invoiceProof: (await proofs(other.binding)).invoiceProof,
    };
    expect(await send(OWNER, mine.id, body)).toEqual([
      422,
      { error: "WRONG_APPLICATION" },
    ]);
  });

  it("finances one invoice once, until the earlier request is withdrawn", async () => {
    const first = await request();
    await send(
      OWNER,
      first.id,
      await proofs(first.binding, { serial: "same" }),
    );
    const second = await request("did:privy:other-cafe");
    const body = await proofs(second.binding, { serial: "same" });
    expect(await send("did:privy:other-cafe", second.id, body)).toEqual([
      409,
      { error: "PROOF_REUSED" },
    ]);
    await call(OWNER, "POST", `/direct-loans/${first.id}/cancel`, {});
    expect(
      (await send("did:privy:other-cafe", second.id, body))[1],
    ).toMatchObject({ status: "offered" });
  });
});

describe("funding and repaying an invoice", () => {
  it("pays out once full and takes it all back on the due date", async () => {
    const { id } = await listed();
    await giveMoney(t, ALICE, 40_000_000);
    await giveMoney(t, BOB, 16_000_000);
    await fund(ALICE, id, 40_000_000);
    const [, active] = await fund(BOB, id, 16_000_000);
    expect(active.status).toBe("active");
    expect(active.installments).toEqual([
      expect.objectContaining({
        seq: 1,
        dueDate: addDaysIso(TODAY, 45),
        principal: 56_000_000,
      }),
    ]);
    expect(await saldo(OWNER)).toBe(56_000_000);

    const due = active.totalDue as number;
    await giveMoney(t, OWNER, due - 56_000_000);
    const [, paid] = await call(OWNER, "POST", `/direct-loans/${id}/payments`, {
      amount: due,
    });
    expect(paid.status).toBe("repaid");
    expect((await saldo(ALICE)) + (await saldo(BOB))).toBe(paid.lenderDue);
  });

  it("stops taking money when the invoice is nearly due", async () => {
    const { id } = await listed();
    await t.admin
      .update(directInvoices)
      .set({ dueDate: addDaysIso(TODAY, 6) })
      .where(eq(directInvoices.loanId, id));
    await giveMoney(t, ALICE, 1_000_000);
    expect(await fund(ALICE, id, 1_000_000)).toEqual([
      409,
      { error: "LOAN_NOT_OPEN" },
    ]);
    expect((await overview(ALICE)).open).toEqual([]);
    expect((await overview(OWNER)).borrowing[0]).toMatchObject({
      status: "open",
      tenorDays: 6,
    });
  });
});
