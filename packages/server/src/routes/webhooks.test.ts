import { createHmac } from "node:crypto";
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
import { decryptJson } from "../crypto";
import { borrowers, kycDocuments, xenditTransactions } from "../db/schema";
import { diditCanonicalJson } from "../integrations/didit";
import { reclaimCallbackToken } from "../integrations/reclaim";
import {
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_S } from "../test/auth";
import { enroll, json, score } from "../test/lending";
import { DEV_WITNESSES } from "../test/proofs";

const DIDIT_SECRET = "didit-webhook-secret";
const XENDIT_TOKEN = "xendit-callback-token";
const WARUNG = "did:privy:warung";
const INVESTOR = "did:privy:investor";

let t: TestApp;
beforeAll(async () => {
  t = await testApp({
    devWitnesses: DEV_WITNESSES,
    integrations: {
      publicAppUrl: "https://lokartha.test",
      didit: {
        apiKey: "didit-key",
        workflowId: "wf-1",
        webhookSecret: DIDIT_SECRET,
      },
      reclaim: {
        appId: "app",
        appSecret: "secret",
        providers: { bank: "prov-bank" },
      },
      xendit: { secretKey: "xnd_test", webhookToken: XENDIT_TOKEN },
    },
  });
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

/** Answers Xendit and Didit API calls by URL; everything else is a bug. */
function stubProviders(routes: Record<string, unknown>): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const match = Object.keys(routes).find((prefix) => url.includes(prefix));
    if (!match) throw new Error(`unexpected fetch ${url}`);
    return Response.json(routes[match]);
  });
}

function postRaw(path: string, body: string, headers: Record<string, string>) {
  return t.app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

describe("POST /webhooks/didit", () => {
  async function signed(payload: unknown, timestamp = TEST_NOW_S) {
    const raw = JSON.stringify(payload);
    const signature = createHmac("sha256", DIDIT_SECRET)
      .update(diditCanonicalJson(raw))
      .digest("hex");
    return postRaw("/webhooks/didit", raw, {
      "X-Signature-V2": signature,
      "X-Timestamp": String(timestamp),
    });
  }

  it("rejects a bad signature and a stale timestamp", async () => {
    const bad = await postRaw("/webhooks/didit", "{}", {
      "X-Signature-V2": "00",
      "X-Timestamp": String(TEST_NOW_S),
    });
    expect(bad.status).toBe(401);
    expect(
      (await signed({ status: "Approved" }, TEST_NOW_S - 600)).status,
    ).toBe(401);
  });

  it("records the verified identity of an approved session", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await seedBorrowerMember(
      t,
      koperasi.koperasiId,
      koperasi.managerDid,
      WARUNG,
    );
    const [borrower] = await t.db
      .select()
      .from(borrowers)
      .where(eq(borrowers.userId, await t.userId(WARUNG)));
    stubProviders({
      "/v3/session/sess-1/decision/": {
        session_id: "sess-1",
        status: "Approved",
        vendor_data: borrower?.id,
        id_verifications: [
          {
            status: "Approved",
            full_name: "Siti Aminah",
            // KTP: NIK is the document's primary number; a distinct
            // personal_number must not win over it.
            document_number: "3273010101900001",
            personal_number: "99999999R",
          },
        ],
      },
    });
    const response = await signed({
      session_id: "sess-1",
      status: "Approved",
      vendor_data: borrower?.id,
      webhook_type: "status.updated",
    });
    expect(response.status).toBe(200);
    const [row] = await t.db
      .select()
      .from(kycDocuments)
      .where(eq(kycDocuments.borrowerId, borrower?.id ?? ""));
    expect(row).toMatchObject({
      status: "verified",
      fixtureId: "didit:sess-1",
    });
    expect(
      row ? decryptJson<string>(testConfig.columnKey, row.nikEnc) : null,
    ).toBe("3273010101900001");
  });
});

describe("POST /webhooks/reclaim", () => {
  it("answers 404 without the application's callback token", async () => {
    const response = await postRaw(
      "/webhooks/reclaim?application=00000000-0000-0000-0000-000000000000&kind=bank&token=nope",
      "{}",
      {},
    );
    expect(response.status).toBe(404);
    const token = reclaimCallbackToken(
      testConfig.nullifierKey,
      "00000000-0000-0000-0000-000000000000",
      "bank",
    );
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("Xendit payout and QRIS repayment", () => {
  it("pays out through Xendit, then applies a captured QRIS payment once", async () => {
    stubProviders({
      "/v2/payouts": { id: "disb-1", status: "ACCEPTED" },
      "/v3/payment_requests": {
        payment_request_id: "pr-1",
        status: "REQUIRES_ACTION",
        actions: [
          {
            type: "PRESENT_TO_CUSTOMER",
            descriptor: "QR_STRING",
            value: "000201QR",
          },
        ],
      },
    });
    const koperasi = await seedKoperasi(t, "alpha");
    await t.call(
      koperasi.managerDid,
      "POST",
      `/koperasi/${koperasi.koperasiId}/capital/deposit`,
      {
        amount: 10_000_000,
      },
    );
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
      amountUsdc: 5_000,
    });
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    await score(t, enrolled);
    const financing = async () =>
      (
        await json<{
          loan: { id: string; status: string; outstanding: number };
        }>(
          await t.call(
            WARUNG,
            "GET",
            `/applications/${enrolled.applicationId}/financing`,
          ),
        )
      ).loan;
    // Grade A is approved, but waits for the account to pay out to.
    expect((await financing()).status).toBe("awaiting_funding");
    const account = await t.call(WARUNG, "POST", "/me/payout-account", {
      koperasiId: koperasi.koperasiId,
      bank: "BCA",
      accountNumber: "1234567890",
      accountHolder: "Siti Aminah",
    });
    expect(account.status).toBe(200);
    const loan = await financing();
    expect(loan.status).toBe("active");

    const payout = await postRaw(
      "/webhooks/xendit",
      JSON.stringify({
        event: "payout.succeeded",
        data: { reference_id: `payout-${loan.id}`, status: "SUCCEEDED" },
      }),
      { "x-callback-token": XENDIT_TOKEN },
    );
    expect(payout.status).toBe(200);

    const qr = await json<{
      referenceId: string;
      qrString: string;
      amount: number;
    }>(
      await t.call(WARUNG, "POST", `/loans/${loan.id}/qris`, {
        amount: 600_000,
      }),
    );
    expect(qr.qrString).toBe("000201QR");
    const capture = JSON.stringify({
      event: "payment.capture",
      data: {
        reference_id: qr.referenceId,
        status: "SUCCEEDED",
        captures: [{ capture_amount: qr.amount }],
      },
    });
    expect(
      (
        await postRaw("/webhooks/xendit", capture, {
          "x-callback-token": "wrong",
        })
      ).status,
    ).toBe(401);
    await postRaw("/webhooks/xendit", capture, {
      "x-callback-token": XENDIT_TOKEN,
    });
    await postRaw("/webhooks/xendit", capture, {
      "x-callback-token": XENDIT_TOKEN,
    });
    expect((await financing()).outstanding).toBe(loan.outstanding - qr.amount);
    const rows = await t.db.select().from(xenditTransactions);
    expect(rows.map((row) => row.status).sort()).toEqual([
      "SUCCEEDED",
      "SUCCEEDED",
    ]);
  });
});
