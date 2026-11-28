import { timingSafeEqual } from "node:crypto";
import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  type VirtualAccountBank,
} from "@lokartha/shared";

const BASE = "https://api.xendit.co";
const TIMEOUT_MS = 15_000;
const PAYMENTS_API_VERSION = "2024-11-11";

/**
 * Indonesian banks a borrower can be paid out to, with their Xendit channel
 * codes for local payouts (BI-FAST/RTGS). Xendit documents local payouts on
 * the channel-code API, not the v3 cross-border routing fields.
 */
export const PAYOUT_BANKS = {
  BCA: { name: "BCA", channel: "ID_BCA" },
  BRI: { name: "BRI", channel: "ID_BRI" },
  MANDIRI: { name: "Mandiri", channel: "ID_MANDIRI" },
  BNI: { name: "BNI", channel: "ID_BNI" },
  PERMATA: { name: "Permata", channel: "ID_PERMATA" },
  CIMB: { name: "CIMB Niaga", channel: "ID_CIMB" },
  BSI: { name: "BSI", channel: "ID_BSI" },
} as const;
export type PayoutBank = keyof typeof PAYOUT_BANKS;

export class XenditError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`xendit answered ${status} ${code}`);
    this.name = "XenditError";
  }
}

async function call<T>(
  secretKey: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> },
): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method: init.method ?? "POST",
    headers: {
      // Basic auth: the secret key is the username, the password is empty.
      Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error_code?: string;
    } | null;
    throw new XenditError(response.status, payload?.error_code ?? "UNKNOWN");
  }
  return (await response.json()) as T;
}

/**
 * Pays a loan out to the borrower's Indonesian bank account with the local
 * channel-code API (`POST /v2/payouts`), the documented BI-FAST/RTGS route.
 * The reference id is also the idempotency key, so a retry never pays twice.
 * For IDR the amount is whole Rupiah.
 */
export function createPayout(
  secretKey: string,
  input: {
    referenceId: string;
    amount: number;
    bank: PayoutDestination;
    accountNumber: string;
    accountHolder: string;
    description: string;
  },
): Promise<{ id: string; status: string }> {
  return call(secretKey, "/v2/payouts", {
    headers: { "idempotency-key": input.referenceId },
    body: {
      reference_id: input.referenceId,
      channel_code: PAYOUT_DESTINATIONS[input.bank].channel,
      channel_properties: {
        account_number: input.accountNumber,
        account_holder_name: input.accountHolder,
      },
      amount: input.amount,
      currency: "IDR",
      description: input.description.slice(0, 100),
    },
  });
}

interface PaymentRequest {
  payment_request_id: string;
  status: string;
  actions?: Array<{ type: string; descriptor: string; value: string }>;
}

/** A dynamic QRIS code for one repayment (Payments API v3, channel QRIS). */
export async function createQrisPayment(
  secretKey: string,
  input: { referenceId: string; amount: number; description: string },
): Promise<{ paymentRequestId: string; qrString: string; status: string }> {
  const created = await call<PaymentRequest>(
    secretKey,
    "/v3/payment_requests",
    {
      headers: { "api-version": PAYMENTS_API_VERSION },
      body: {
        reference_id: input.referenceId,
        type: "PAY",
        country: "ID",
        currency: "IDR",
        request_amount: input.amount,
        capture_method: "AUTOMATIC",
        channel_code: "QRIS",
        description: input.description,
      },
    },
  );
  const qr = created.actions?.find(
    (action) => action.descriptor === "QR_STRING",
  );
  if (!qr) throw new XenditError(502, "NO_QR_STRING");
  return {
    paymentRequestId: created.payment_request_id,
    qrString: qr.value,
    status: created.status,
  };
}

/** A virtual account that takes exactly `amount` by bank transfer. */
export async function createVirtualAccount(
  secretKey: string,
  input: {
    referenceId: string;
    amount: number;
    bank: VirtualAccountBank;
    description: string;
  },
): Promise<{ paymentRequestId: string; accountNumber: string }> {
  const created = await call<PaymentRequest>(
    secretKey,
    "/v3/payment_requests",
    {
      headers: { "api-version": PAYMENTS_API_VERSION },
      body: {
        reference_id: input.referenceId,
        type: "PAY",
        country: "ID",
        currency: "IDR",
        request_amount: input.amount,
        capture_method: "AUTOMATIC",
        channel_code: `${input.bank}_VIRTUAL_ACCOUNT`,
        channel_properties: { display_name: "Lokartha" },
        description: input.description,
      },
    },
  );
  const number = created.actions?.find(
    (action) => action.descriptor === "VIRTUAL_ACCOUNT_NUMBER",
  );
  if (!number) throw new XenditError(502, "NO_ACCOUNT_NUMBER");
  return {
    paymentRequestId: created.payment_request_id,
    accountNumber: number.value,
  };
}

/**
 * Xendit's hosted payment page (`/v2/invoices`): the payer picks a virtual
 * account, QRIS, an e-wallet or a retail outlet there. In test mode the page
 * itself offers to simulate the payment.
 */
export async function createInvoice(
  secretKey: string,
  input: {
    referenceId: string;
    amount: number;
    description: string;
    /** Where the page sends the payer when done, paid or not. */
    returnUrl?: string;
  },
): Promise<{ id: string; url: string }> {
  const created = await call<{ id: string; invoice_url: string }>(
    secretKey,
    "/v2/invoices",
    {
      body: {
        external_id: input.referenceId,
        amount: input.amount,
        currency: "IDR",
        description: input.description,
        ...(input.returnUrl
          ? {
              success_redirect_url: input.returnUrl,
              failure_redirect_url: input.returnUrl,
            }
          : {}),
      },
    },
  );
  return { id: created.id, url: created.invoice_url };
}

/** Where a payment page stands; `PAID` becomes `SETTLED` later. */
export async function getInvoice(
  secretKey: string,
  invoiceId: string,
): Promise<{ status: string; amount: number }> {
  const found = await call<{ status: string; paid_amount?: number }>(
    secretKey,
    `/v2/invoices/${encodeURIComponent(invoiceId)}`,
    { method: "GET" },
  );
  return { status: found.status, amount: found.paid_amount ?? 0 };
}

/** The statuses of a payment page that has been paid. */
export const PAID_INVOICE = ["PAID", "SETTLED"];

/** Test mode only: pays a payment request as if a customer scanned it. */
export function simulatePayment(
  secretKey: string,
  paymentRequestId: string,
  amount: number,
): Promise<unknown> {
  return call(
    secretKey,
    `/v3/payment_requests/${encodeURIComponent(paymentRequestId)}/simulate`,
    { headers: { "api-version": PAYMENTS_API_VERSION }, body: { amount } },
  );
}

/** Where a QRIS payment stands, for when its callback never arrives. */
export async function getPaymentRequest(
  secretKey: string,
  paymentRequestId: string,
): Promise<{ status: string; amount: number }> {
  const found = await call<{ status: string; request_amount?: number }>(
    secretKey,
    `/v3/payment_requests/${encodeURIComponent(paymentRequestId)}`,
    { method: "GET", headers: { "api-version": PAYMENTS_API_VERSION } },
  );
  return { status: found.status, amount: found.request_amount ?? 0 };
}

/** Where a payout stands, for when its callback never arrives. */
export async function getPayout(
  secretKey: string,
  payoutId: string,
): Promise<{ status: string; failureCode: string | null }> {
  const found = await call<{ status: string; failure_code?: string }>(
    secretKey,
    `/v2/payouts/${encodeURIComponent(payoutId)}`,
    { method: "GET" },
  );
  return { status: found.status, failureCode: found.failure_code ?? null };
}

/** The payout sent under our reference id, if Xendit has one. */
export async function findPayout(
  secretKey: string,
  referenceId: string,
): Promise<{
  id: string;
  status: string;
  failureCode: string | null;
} | null> {
  const found = await call<{
    data: Array<{ id: string; status: string; failure_code?: string }>;
  }>(secretKey, `/v2/payouts?reference_id=${encodeURIComponent(referenceId)}`, {
    method: "GET",
  });
  const [payout] = found.data;
  return payout
    ? {
        id: payout.id,
        status: payout.status,
        failureCode: payout.failure_code ?? null,
      }
    : null;
}

/**
 * Whether an error means Xendit turned the request down, so nothing was sent. A
 * timeout, a server error, a rate limit or a duplicate leaves that unknown.
 */
export function isRefusal(error: unknown): error is XenditError {
  return (
    error instanceof XenditError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 409, 429].includes(error.status)
  );
}

/** Xendit signs nothing: a webhook is genuine when it carries our callback token. */
export function verifyXenditToken(
  expected: string,
  given: string | undefined,
): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
