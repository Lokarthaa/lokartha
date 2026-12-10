import { isoDay, sampleInvoice } from "@lokartha/shared";
import { ResultVerificationError } from "@reclaimprotocol/client";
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
import { directLoans, reclaimSessions, sourceProofs } from "../db/schema";
import { seedKoperasi, type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  holderName,
  sample,
  verifyIdentity,
} from "../test/direct";
import { type Enrolled, enroll, json } from "../test/lending";
import { DEV_WITNESSES } from "../test/proofs";
import {
  envelope,
  type FakeReclaim,
  fakeReclaim,
  personaOutcome,
  proofOutcome,
  RECLAIM_TEST,
  resultDelivery,
  SESSION_ID,
} from "../test/reclaim";

const WARUNG = "did:privy:warung";
const NOTHING = "00000000-0000-7000-8000-000000000000";

let t: TestApp;
let off: TestApp;
let reclaim: FakeReclaim;
let offReclaim: FakeReclaim;
beforeAll(async () => {
  reclaim = fakeReclaim();
  t = await testApp(DIRECT_OVERRIDES, undefined, undefined, { reclaim });
  offReclaim = fakeReclaim();
  off = await testApp({ devWitnesses: DEV_WITNESSES }, undefined, undefined, {
    reclaim: offReclaim,
  });
});
afterAll(async () => {
  await t.close();
  await off.close();
});
beforeEach(async () => {
  await t.reset();
  await off.reset();
  reclaim.start.mockReset();
  reclaim.receive.mockReset();
  reclaim.start.mockResolvedValue({
    requestUrl: `https://verify.test/?sessionId=${SESSION_ID}&api=2`,
    sessionId: SESSION_ID,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const sessionRow = async (id = SESSION_ID) =>
  (
    await t.db.select().from(reclaimSessions).where(eq(reclaimSessions.id, id))
  )[0];

const callback = (body: unknown, app: TestApp = t) =>
  app.call(null, "POST", "/webhooks/reclaim", body);

/** An application with its Reclaim session started. */
async function started(): Promise<Enrolled> {
  const koperasi = await seedKoperasi(t, "alpha");
  const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
    amount: 2_000_000,
    tenorMonths: 3,
  });
  const response = await t.call(
    WARUNG,
    "POST",
    `/applications/${enrolled.applicationId}/reclaim`,
    { kind: "bank" },
  );
  expect(response.status).toBe(201);
  return enrolled;
}

const bankProof = (enrolled: Enrolled, identifier?: string) =>
  personaOutcome(
    enrolled.persona,
    "bank",
    {
      applicationRef: enrolled.applicationRef,
      applicantRef: enrolled.applicantRef,
    },
    identifier ? { identifier } : {},
  );

const proofCount = async (applicationId: string) =>
  (
    await t.db
      .select()
      .from(sourceProofs)
      .where(eq(sourceProofs.applicationId, applicationId))
  ).length;

describe("POST /applications/:id/reclaim", () => {
  it("starts a Builder session and remembers it", async () => {
    const enrolled = await started();
    expect(reclaim.start).toHaveBeenCalledWith(RECLAIM_TEST, {
      kind: "bank",
      applicationRef: enrolled.applicationRef,
      applicantRef: enrolled.applicantRef,
    });
    expect(await sessionRow()).toMatchObject({
      id: SESSION_ID,
      purpose: "application",
      targetId: enrolled.applicationId,
      kind: "bank",
      status: "pending",
      failureReason: null,
    });
  });

  it("answers with the link and session id", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    const response = await t.call(
      WARUNG,
      "POST",
      `/applications/${enrolled.applicationId}/reclaim`,
      { kind: "bank" },
    );
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({
      requestUrl: `https://verify.test/?sessionId=${SESSION_ID}&api=2`,
      sessionId: SESSION_ID,
    });
  });

  it("is disabled for a source without a provider", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    const response = await t.call(
      WARUNG,
      "POST",
      `/applications/${enrolled.applicationId}/reclaim`,
      { kind: "payroll" },
    );
    expect([response.status, await json(response)]).toEqual([
      409,
      { error: "PROOF_PROVIDER_DISABLED" },
    ]);
    expect(reclaim.start).not.toHaveBeenCalled();
    expect(await sessionRow()).toBeUndefined();
  });

  it("is disabled without a Reclaim organization", async () => {
    const koperasi = await seedKoperasi(off, "alpha");
    const enrolled = await enroll(off, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    const response = await off.call(
      WARUNG,
      "POST",
      `/applications/${enrolled.applicationId}/reclaim`,
      { kind: "bank" },
    );
    expect(response.status).toBe(409);
    expect(offReclaim.start).not.toHaveBeenCalled();
  });
});

describe("POST /direct-loans/:id/reclaim", () => {
  async function loan(): Promise<string> {
    await verifyIdentity(t, WARUNG);
    const response = await t.call(WARUNG, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    expect(response.status).toBe(201);
    return (await json<{ id: string }>(response)).id;
  }

  it("starts a bank session for the request and remembers it", async () => {
    const id = await loan();
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    const response = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/reclaim`,
      {
        dataConsent: true,
      },
    );
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({
      requestUrl: `https://verify.test/?sessionId=${SESSION_ID}&api=2`,
      sessionId: SESSION_ID,
    });
    expect(reclaim.start).toHaveBeenCalledWith(RECLAIM_TEST, {
      kind: "bank",
      applicationRef: row?.applicationRef,
      applicantRef: row?.applicantRef,
    });
    expect(await sessionRow()).toMatchObject({
      purpose: "direct",
      targetId: id,
      kind: "bank",
      status: "pending",
    });
  });

  it("needs the borrower's consent to read the data", async () => {
    const id = await loan();
    const response = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/reclaim`,
      {},
    );
    expect([response.status, await json(response)]).toEqual([
      409,
      { error: "CONSENT_REQUIRED" },
    ]);
    expect(reclaim.start).not.toHaveBeenCalled();
  });

  it("is disabled without a Reclaim organization", async () => {
    // `off` has no Reclaim organization at all.
    await demoIdentity(off, WARUNG);
    const created = await off.call(WARUNG, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const { id } = await json<{ id: string }>(created);
    const response = await off.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/reclaim`,
      { dataConsent: true },
    );
    expect(response.status).toBe(409);
  });
});

describe("POST /webhooks/reclaim", () => {
  it("takes the proofs of a verified result into the application", async () => {
    const enrolled = await started();
    const body = envelope("verification_success");
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));

    const response = await callback(body);

    expect(response.status).toBe(200);
    // The session id handed to `receive` is our row's, and the body is passed through.
    expect(reclaim.receive).toHaveBeenCalledWith(
      RECLAIM_TEST,
      body,
      SESSION_ID,
    );
    expect(await proofCount(enrolled.applicationId)).toBe(1);
    expect(await sessionRow()).toMatchObject({
      status: "success",
      failureReason: null,
    });
  });

  it("needs no sign-in token: Builder signs the result instead", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));
    const response = await t.app.request("/webhooks/reclaim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope("verification_success")),
    });
    expect(response.status).toBe(200);
  });

  it("ignores a repeated delivery of a result already taken", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));
    await callback(envelope("verification_success"));
    const again = await callback(envelope("verification_success"));
    expect(again.status).toBe(200);
    expect(reclaim.receive).toHaveBeenCalledTimes(1);
    expect(await proofCount(enrolled.applicationId)).toBe(1);
  });

  it("counts a proof that was already taken as taken", async () => {
    const enrolled = await started();
    const proof = bankProof(enrolled);
    reclaim.receive.mockResolvedValue(resultDelivery([proof]));
    await callback(envelope("verification_success"));
    // A second session of the same application delivers the same proof.
    const second = "019e0000-0000-7000-8000-000000000002";
    reclaim.start.mockResolvedValue({
      requestUrl: "https://verify.test/2",
      sessionId: second,
    });
    await t.call(
      WARUNG,
      "POST",
      `/applications/${enrolled.applicationId}/reclaim`,
      { kind: "bank" },
    );
    reclaim.receive.mockResolvedValue(
      resultDelivery([proof], "success", second),
    );
    const response = await callback(envelope("verification_success", second));
    expect(response.status).toBe(200);
    expect(await proofCount(enrolled.applicationId)).toBe(1);
    expect((await sessionRow(second))?.status).toBe("success");
  });

  it.each([
    ["verification_cancelled", "cancelled"],
    ["session_expired", "expired"],
    ["verification_rejected", "rejected"],
    ["verification_error", "error"],
  ])(
    "records the %s event as %s and acknowledges it",
    async (event, status) => {
      await started();
      reclaim.receive.mockResolvedValue({
        kind: "event",
        event: event as never,
        eventData: {},
      });
      const response = await callback(envelope(event));
      expect(response.status).toBe(200);
      expect((await sessionRow())?.status).toBe(status);
    },
  );

  it("leaves the status alone for a progress event", async () => {
    await started();
    reclaim.receive.mockResolvedValue({
      kind: "event",
      event: "verification_client_opened",
      eventData: {},
    });
    const response = await callback(envelope("verification_client_opened"));
    expect(response.status).toBe(200);
    expect((await sessionRow())?.status).toBe("pending");
  });

  it.each(["rejected", "error", "cancelled"] as const)(
    "records a signed %s result without taking anything",
    async (status) => {
      const enrolled = await started();
      reclaim.receive.mockResolvedValue(resultDelivery([], status));
      const response = await callback(envelope(`verification_${status}`));
      expect(response.status).toBe(200);
      expect((await sessionRow())?.status).toBe(status);
      expect(await proofCount(enrolled.applicationId)).toBe(0);
    },
  );

  it("does not let a late event undo a success", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));
    await callback(envelope("verification_success"));
    reclaim.receive.mockResolvedValue({
      kind: "event",
      event: "session_expired",
      eventData: {},
    });
    await callback(envelope("session_expired"));
    expect((await sessionRow())?.status).toBe("success");
  });

  it("asks Builder to retry when verification failed for a temporary reason", async () => {
    await started();
    reclaim.receive.mockRejectedValue(
      new ResultVerificationError({
        reason: "jwks-fetch-failed",
        retryable: true,
        payload: {},
      }),
    );
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(503);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "jwks-fetch-failed",
    });
  });

  it("acknowledges a result that can never be valid, and records why", async () => {
    await started();
    reclaim.receive.mockRejectedValue(
      new ResultVerificationError({
        reason: "bad-signature",
        retryable: false,
        payload: {},
      }),
    );
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "bad-signature",
    });
  });

  it("takes a result that Builder redelivers after a temporary failure", async () => {
    const enrolled = await started();
    reclaim.receive.mockRejectedValueOnce(
      new ResultVerificationError({
        reason: "jwks-fetch-failed",
        retryable: true,
        payload: {},
      }),
    );
    expect((await callback(envelope("verification_success"))).status).toBe(503);
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));
    expect((await callback(envelope("verification_success"))).status).toBe(200);
    expect((await sessionRow())?.status).toBe("success");
  });

  it("answers 5xx for a configuration problem, so Builder redelivers", async () => {
    await started();
    reclaim.receive.mockRejectedValue(new Error("decryption key missing"));
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(500);
    expect((await sessionRow())?.status).toBe("pending");
  });

  it("acknowledges and ignores a session it did not start", async () => {
    await started();
    const response = await callback(envelope("verification_success", NOTHING));
    expect(response.status).toBe(200);
    expect(reclaim.receive).not.toHaveBeenCalled();
    expect((await sessionRow())?.status).toBe("pending");
  });

  it.each([
    ["no session id", envelope("verification_success", null)],
    ["no body", null],
    ["a list", []],
  ])("acknowledges and ignores a delivery with %s", async (_name, body) => {
    await started();
    const response = await callback(body);
    expect(response.status).toBe(200);
    expect(reclaim.receive).not.toHaveBeenCalled();
  });

  it("is off without a Reclaim organization", async () => {
    const response = await callback(envelope("verification_success"), off);
    expect(response.status).toBe(404);
    expect(offReclaim.receive).not.toHaveBeenCalled();
  });

  it("rejects a proof of another provider", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(
      resultDelivery([
        personaOutcome(
          enrolled.persona,
          "bank",
          {
            applicationRef: enrolled.applicationRef,
            applicantRef: enrolled.applicantRef,
          },
          { providerId: "prov-other" },
        ),
      ]),
    );
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect(await proofCount(enrolled.applicationId)).toBe(0);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "UNKNOWN_PROVIDER",
    });
  });

  it("rejects a proof bound to another applicant", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(
      resultDelivery([
        personaOutcome(enrolled.persona, "bank", {
          applicationRef: enrolled.applicationRef,
          applicantRef: "someone-else",
        }),
      ]),
    );
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect(await proofCount(enrolled.applicationId)).toBe(0);
    expect((await sessionRow())?.failureReason).toBe("WRONG_APPLICANT");
  });

  it("takes the good proof of a result that also holds a bad one", async () => {
    const enrolled = await started();
    reclaim.receive.mockResolvedValue(
      resultDelivery([
        personaOutcome(enrolled.persona, "bank", {
          applicationRef: enrolled.applicationRef,
          applicantRef: "someone-else",
        }),
        bankProof(enrolled),
      ]),
    );
    await callback(envelope("verification_success"));
    expect(await proofCount(enrolled.applicationId)).toBe(1);
    expect((await sessionRow())?.status).toBe("success");
  });

  it("records a result without proofs as invalid", async () => {
    await started();
    reclaim.receive.mockResolvedValue(resultDelivery([]));
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "NO_PROOF",
    });
  });

  it("does not take proofs for an application that is gone", async () => {
    const enrolled = await started();
    await t.admin
      .update(reclaimSessions)
      .set({ targetId: NOTHING })
      .where(eq(reclaimSessions.id, SESSION_ID));
    reclaim.receive.mockResolvedValue(resultDelivery([bankProof(enrolled)]));
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect((await sessionRow())?.failureReason).toBe("TARGET_NOT_FOUND");
  });
});

describe("POST /webhooks/reclaim for a loan request", () => {
  async function startedLoan() {
    await verifyIdentity(t, WARUNG);
    const created = await t.call(WARUNG, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const { id } = await json<{ id: string }>(created);
    const started = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/reclaim`,
      {
        dataConsent: true,
      },
    );
    expect(started.status).toBe(201);
    const [loan] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    if (!loan) throw new Error("no loan");
    return loan;
  }

  it("checks the bank proof against the request's references", async () => {
    const loan = await startedLoan();
    reclaim.receive.mockResolvedValue(
      resultDelivery([
        personaOutcome(sample(), "bank", {
          applicationRef: loan.applicationRef,
          applicantRef: "someone-else",
        }),
      ]),
    );
    const response = await callback(envelope("verification_success"));
    expect(response.status).toBe(200);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "WRONG_APPLICANT",
    });
  });

  /** A second session on the same request, for the QRIS sales. */
  const QRIS_SESSION = "019e0000-0000-7000-8000-000000000002";
  async function startedQris(loanId: string) {
    reclaim.start.mockResolvedValueOnce({
      requestUrl: `https://verify.test/?sessionId=${QRIS_SESSION}&api=2`,
      sessionId: QRIS_SESSION,
    });
    const response = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${loanId}/reclaim`,
      { dataConsent: true, kind: "qris" },
    );
    expect(response.status).toBe(201);
  }

  type Loan = Awaited<ReturnType<typeof startedLoan>>;
  const deliver = (loan: Loan, kind: "bank" | "qris", sessionId: string) => {
    reclaim.receive.mockResolvedValue(
      resultDelivery(
        [
          personaOutcome(
            sample(),
            kind,
            {
              applicationRef: loan.applicationRef,
              applicantRef: loan.applicantRef,
            },
            { providerId: RECLAIM_TEST.providers[kind] },
          ),
        ],
        "success",
        sessionId,
      ),
    );
    return callback(envelope("verification_success", sessionId));
  };

  /** The status the borrower sees. */
  const statusOf = async (id: string) =>
    (
      await json<{ borrowing: Array<{ id: string; status: string }> }>(
        await t.call(WARUNG, "GET", "/direct-loans"),
      )
    ).borrowing.find((row) => row.id === id)?.status;

  const progressOf = async (id: string) =>
    json(await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`));

  it("keeps the first source and scores the request when the second arrives", async () => {
    const loan = await startedLoan();
    expect((await deliver(loan, "bank", SESSION_ID)).status).toBe(200);
    expect(await statusOf(loan.id)).toBe("verifying");
    expect(await progressOf(loan.id)).toEqual({
      bank: "received",
      qris: "none",
      invoice: "none",
      payroll: "none",
      ideb: "none",
    });
    expect((await sessionRow())?.proofEnc).toEqual(expect.any(String));

    await startedQris(loan.id);
    expect(await progressOf(loan.id)).toEqual({
      bank: "received",
      qris: "waiting",
      invoice: "none",
      payroll: "none",
      ideb: "none",
    });
    expect((await deliver(loan, "qris", QRIS_SESSION)).status).toBe(200);
    expect(await sessionRow(QRIS_SESSION)).toMatchObject({
      status: "success",
      failureReason: null,
    });
    expect(await statusOf(loan.id)).toBe("offered");
    // Nothing of the statements stays behind.
    const rows = await t.db.select().from(reclaimSessions);
    expect(rows.map((row) => row.proofEnc)).toEqual([null, null]);
  });

  it("takes the two sources in either order", async () => {
    const loan = await startedLoan();
    await startedQris(loan.id);
    await deliver(loan, "qris", QRIS_SESSION);
    await deliver(loan, "bank", SESSION_ID);
    expect(await statusOf(loan.id)).toBe("offered");
  });

  it("refuses a bank session that answers with QRIS data only", async () => {
    const loan = await startedLoan();
    await deliver(loan, "qris", SESSION_ID);
    expect(await sessionRow()).toMatchObject({
      status: "invalid",
      failureReason: "UNKNOWN_PROVIDER",
    });
  });
});

describe("POST /webhooks/reclaim for an invoice request", () => {
  const INVOICE_SESSION = "019e0000-0000-7000-8000-000000000003";

  async function invoiceLoan() {
    await verifyIdentity(t, WARUNG);
    const created = await t.call(WARUNG, "POST", "/direct-loans", {
      product: "invoice",
      businessName: "Kafe Senja",
      purpose: "Beli bahan baku",
    });
    expect(created.status).toBe(201);
    const { id } = await json<{ id: string }>(created);
    const [loan] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    if (!loan) throw new Error("no loan");
    return loan;
  }
  type Loan = Awaited<ReturnType<typeof invoiceLoan>>;

  async function start(
    loanId: string,
    kind: "bank" | "invoice",
    sessionId: string,
  ) {
    reclaim.start.mockResolvedValueOnce({
      requestUrl: `https://verify.test/?sessionId=${sessionId}&api=2`,
      sessionId,
    });
    const response = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${loanId}/reclaim`,
      { dataConsent: true, kind },
    );
    expect(response.status).toBe(201);
  }

  const invoiceData = (loan: Loan) =>
    JSON.stringify(
      sampleInvoice({
        sample: "faktur_lancar",
        sellerName: holderName(),
        today: isoDay(TEST_NOW_MS),
        serial: loan.applicationRef,
      }),
    );

  const deliver = (
    sessionId: string,
    outcome: Parameters<typeof resultDelivery>[0][number],
  ) => {
    reclaim.receive.mockResolvedValue(
      resultDelivery([outcome], "success", sessionId),
    );
    return callback(envelope("verification_success", sessionId));
  };
  const bankOf = (loan: Loan) =>
    personaOutcome(
      sample(),
      "bank",
      { applicationRef: loan.applicationRef, applicantRef: loan.applicantRef },
      { providerId: RECLAIM_TEST.providers.bank },
    );
  const invoiceOf = (loan: Loan, applicantRef = loan.applicantRef) =>
    proofOutcome({
      providerId: RECLAIM_TEST.providers.invoice,
      applicationRef: loan.applicationRef,
      applicantRef,
      data: invoiceData(loan),
    });

  const statusOf = async (id: string) =>
    (
      await json<{ borrowing: Array<{ id: string; status: string }> }>(
        await t.call(WARUNG, "GET", "/direct-loans"),
      )
    ).borrowing.find((row) => row.id === id)?.status;

  it("scores the request from the bank and the e-Faktur invoice", async () => {
    const loan = await invoiceLoan();
    await start(loan.id, "bank", SESSION_ID);
    await start(loan.id, "invoice", INVOICE_SESSION);
    expect((await deliver(SESSION_ID, bankOf(loan))).status).toBe(200);
    expect(await statusOf(loan.id)).toBe("verifying");
    expect((await deliver(INVOICE_SESSION, invoiceOf(loan))).status).toBe(200);
    expect(await sessionRow(INVOICE_SESSION)).toMatchObject({
      status: "success",
      failureReason: null,
    });
    expect(await statusOf(loan.id)).toBe("offered");
    const rows = await t.db.select().from(reclaimSessions);
    expect(rows.map((row) => row.proofEnc)).toEqual([null, null]);
  });

  it("takes the invoice first, then the bank", async () => {
    const loan = await invoiceLoan();
    await start(loan.id, "invoice", INVOICE_SESSION);
    await start(loan.id, "bank", SESSION_ID);
    await deliver(INVOICE_SESSION, invoiceOf(loan));
    expect(await statusOf(loan.id)).toBe("verifying");
    await deliver(SESSION_ID, bankOf(loan));
    expect(await statusOf(loan.id)).toBe("offered");
  });

  it("refuses an invoice bound to another applicant", async () => {
    const loan = await invoiceLoan();
    await start(loan.id, "invoice", INVOICE_SESSION);
    await deliver(INVOICE_SESSION, invoiceOf(loan, "someone-else"));
    expect(await sessionRow(INVOICE_SESSION)).toMatchObject({
      status: "invalid",
      failureReason: "WRONG_APPLICANT",
    });
  });

  it("refuses an invoice session that answers with a bank proof", async () => {
    const loan = await invoiceLoan();
    await start(loan.id, "invoice", INVOICE_SESSION);
    await deliver(INVOICE_SESSION, bankOf(loan));
    expect(await sessionRow(INVOICE_SESSION)).toMatchObject({
      status: "invalid",
      failureReason: "UNKNOWN_PROVIDER",
    });
  });

  it("refuses an invoice for a cash-flow request", async () => {
    await verifyIdentity(t, WARUNG);
    const created = await t.call(WARUNG, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const { id } = await json<{ id: string }>(created);
    const [loan] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    if (!loan) throw new Error("no loan");
    await start(loan.id, "invoice", INVOICE_SESSION);
    await deliver(INVOICE_SESSION, invoiceOf(loan));
    expect(await sessionRow(INVOICE_SESSION)).toMatchObject({
      status: "invalid",
      failureReason: "UNKNOWN_PROVIDER",
    });
  });
});
