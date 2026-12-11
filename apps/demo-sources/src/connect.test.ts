/** Connecting a mock bank account: log in there, choose the data, allow, return. */
import {
  addDays,
  DevProofVerifier,
  externalCheckOf,
  extractHistory,
  qrisMonths,
  RuleBasedExtractor,
  scoreDirect,
  verifyInvoiceProof,
} from "@lokartha/shared";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { BANK_PROFILES } from "./connect";
import { get, type Harness, harness } from "./test-harness";

const RETURN = "http://localhost:3001/apply";
const binding = {
  applicationRef: "a".repeat(32),
  applicantRef: "b".repeat(32),
};

const query = (extra: Record<string, string> = {}) =>
  `/bank/connect?${new URLSearchParams({ return: RETURN, product: "cashflow", bank: "BSI", ...extra })}`;

const form = (fields: Record<string, string>, cookie?: string) => ({
  method: "POST",
  headers: {
    "Content-Type": "application/x-www-form-urlencoded",
    ...(cookie ? { Cookie: cookie } : {}),
  },
  body: new URLSearchParams(fields).toString(),
});

async function signIn(h: Harness, next?: string) {
  const response = await h.app.request(
    "/bank/login",
    form({
      username: "warung_qris_lancar",
      password: h.config.loginPassword,
      ...(next ? { next } : {}),
    }),
  );
  return {
    cookie: response.headers.getSetCookie()[0]?.split(";")[0] ?? "",
    location: response.headers.get("location"),
  };
}

/** Allows the connection and returns the code the app receives. */
async function allow(h: Harness, fields: Record<string, string> = {}) {
  const { cookie } = await signIn(h);
  const response = await h.app.request(
    "/bank/connect",
    form(
      {
        return: RETURN,
        product: "cashflow",
        bank: "BSI",
        kondisi: "warung_qris_lancar",
        ...fields,
      },
      cookie,
    ),
  );
  expect(response.status).toBe(303);
  const target = new URL(response.headers.get("location") ?? "");
  expect(target.origin + target.pathname).toBe(RETURN);
  return target.searchParams.get("bank_code") ?? "";
}

const proofs = (h: Harness, code: string) =>
  h.app.request("/bank/api/connected-proofs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, ...binding }),
  });

async function verified(h: Harness, code: string) {
  const response = await proofs(h, code);
  expect(response.status).toBe(200);
  const body = (await response.json()) as Record<string, unknown>;
  const witnesses = (key: "bank" | "ideb") => [
    privateKeyToAccount(h.config.signerKeys[key]).address,
  ];
  const expected = {
    ...binding,
    nowS: Math.floor((h.config.now?.() ?? 0) / 1000),
    trustedWitnesses: {
      bank: witnesses("bank"),
      qris: [],
      payroll: [],
      ideb: witnesses("ideb"),
    },
  };
  const verifier = new DevProofVerifier();
  const bank = await verifier.verify(body.proof, expected);
  const credit = await verifier.verify(body.creditProof, expected);
  if (!bank.ok || bank.source.kind !== "bank") throw new Error("bank proof");
  if (!credit.ok || credit.source.kind !== "ideb") throw new Error("credit");
  const sales = body.qrisProof
    ? await verifier.verify(body.qrisProof, {
        ...expected,
        trustedWitnesses: {
          ...expected.trustedWitnesses,
          qris: [privateKeyToAccount(h.config.signerKeys.qris).address],
        },
      })
    : undefined;
  const invoice = body.invoiceProof
    ? await verifyInvoiceProof(body.invoiceProof, {
        ...expected,
        trustedWitnesses: witnesses("bank"),
      })
    : undefined;
  return {
    statement: bank.source.data,
    credit: credit.source.data,
    invoice,
    sales,
  };
}

const days = (statement: { periodStart: string; periodEnd: string }) =>
  (Date.parse(statement.periodEnd) - Date.parse(statement.periodStart)) /
    86_400_000 +
  1;
/** Months with QRIS sales in the six month window the app scores. */
const monthsOf = (data: Awaited<ReturnType<typeof verified>>) =>
  qrisMonths(
    data.sales?.ok && data.sales.source.kind === "qris"
      ? data.sales.source.data.settlements
      : [],
    {
      start: addDays(data.statement.periodEnd, -181),
      end: data.statement.periodEnd,
    },
  );

describe("opening the connection", () => {
  it("asks to log in first, then comes back to the same request", async () => {
    const h = harness();
    const first = await get(h.app, query());
    expect(first.status).toBe(302);
    const login = new URL(first.headers.get("location") ?? "", "http://x");
    expect(login.pathname).toBe("/bank/login");
    const next = login.searchParams.get("next") ?? "";
    expect(next).toBe(query());
    expect(
      await (await get(h.app, login.pathname + login.search)).text(),
    ).toContain('name="next"');
    expect((await signIn(h, next)).location).toBe(next);
  });

  it("never follows a next address outside the connection", async () => {
    const h = harness();
    expect((await signIn(h, "https://evil.test/x")).location).toBe("/bank/");
  });

  it("shows the bank, the account and what will be shared", async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    const response = await get(h.app, query(), cookie);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("BSI");
    expect(html).toContain("Izinkan");
    expect(html).toContain("Muat ulang data");
    for (const profile of BANK_PROFILES) expect(html).toContain(profile.label);
    // The form may only lead back to the app that asked.
    expect(response.headers.get("content-security-policy")).toContain(
      "form-action 'self' http://localhost:3001",
    );
  });

  it("previews the income asked for", async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    const html = await (
      await get(h.app, query({ pemasukan: "30000000" }), cookie)
    ).text();
    expect(html).toMatch(/Rp(30\.000\.0\d\d|29\.999\.9\d\d)/);
  });

  it("refuses to send anyone to an unknown address", async () => {
    const h = harness({ appOrigins: ["https://app.example"] });
    const { cookie } = await signIn(h);
    const bad = query({ return: "https://evil.test/apply" });
    expect((await get(h.app, bad, cookie)).status).toBe(400);
    expect(
      (
        await h.app.request(
          "/bank/connect",
          form(
            {
              return: "https://evil.test/apply",
              product: "cashflow",
              bank: "BSI",
              kondisi: "warung_qris_lancar",
            },
            cookie,
          ),
        )
      ).status,
    ).toBe(400);
    const good = query({ return: "https://app.example/apply" });
    expect((await get(h.app, good, cookie)).status).toBe(200);
  });

  it("needs a login to allow", async () => {
    const h = harness();
    const response = await h.app.request(
      "/bank/connect",
      form({ return: RETURN, product: "cashflow", bank: "BSI" }),
    );
    expect(response.status).toBe(401);
  });
});

describe("the data handed over", () => {
  it("is the account chosen at the bank, with its credit history", async () => {
    const h = harness();
    const data = await verified(
      h,
      await allow(h, { kondisi: "warung_kol3_arus_kas_bagus" }),
    );
    expect(externalCheckOf(data.credit)).toBe("arrears");
    expect(data.invoice).toBeUndefined();
  });

  it("follows the monthly income set at the bank, balances included", async () => {
    const h = harness();
    const { statement } = await verified(
      h,
      await allow(h, { pemasukan: "30000000" }),
    );
    const income = statement.transactions
      .filter((tx) => tx.direction === "in")
      .reduce((total, tx) => total + tx.amount, 0);
    expect(Math.abs(income / (days(statement) / 30) - 30_000_000)).toBeLessThan(
      200,
    );
    let balance = statement.openingBalance;
    for (const tx of statement.transactions) {
      balance += tx.direction === "in" ? tx.amount : -tx.amount;
      expect(tx.balanceAfter).toBe(balance);
    }
  });

  it("carries the invoice filled in at the bank", async () => {
    const h = harness();
    const data = await verified(
      h,
      await allow(h, {
        product: "invoice",
        nilai: "120000000",
        tempo: "60",
        status: "BELUM_DIBAYAR",
        pembeli: "PT Maju Jaya",
        bayar: "2",
      }),
    );
    const today = new Date(h.config.now?.() ?? 0).toISOString().slice(0, 10);
    expect(data.invoice).toMatchObject({
      ok: true,
      invoice: {
        amount: 120_000_000,
        dueDate: addDays(today, 60),
        buyer: { name: "PT Maju Jaya" },
        seller: { name: data.statement.accountHolderName },
        status: "BELUM_DIBAYAR",
      },
    });
    if (data.invoice?.ok) {
      expect(data.invoice.invoice.buyerPayments).toHaveLength(2);
    }
  });

  it("is refused for a forged or expired code", async () => {
    const h = harness();
    const code = await allow(h);
    const [body] = code.split(".");
    expect((await proofs(h, `${body}.AAAA`)).status).toBe(401);
    h.advance(11 * 60 * 1000);
    expect((await proofs(h, code)).status).toBe(401);
  });
});

describe("six months of history (PRD §2.1)", () => {
  it("shares a statement and QRIS sales covering them", async () => {
    const h = harness({ rollToToday: true });
    const data = await verified(h, await allow(h));
    expect(days(data.statement)).toBeGreaterThanOrEqual(182);
    expect(monthsOf(data)).toBe(6);
  });

  it.each([
    ["3", 3],
    ["0", 0],
  ])("can show a shop with %s months of QRIS", async (qris, months) => {
    const h = harness({ rollToToday: true });
    const data = await verified(h, await allow(h, { qris }));
    expect(monthsOf(data)).toBe(months);
  });
});

describe("what each account condition leads to", () => {
  it.each(BANK_PROFILES)("$label", async ({ id, expected }) => {
    const h = harness({ rollToToday: true });
    const data = await verified(h, await allow(h, { kondisi: id }));
    const { statement, credit, sales } = data;
    if (sales) expect(sales).toMatchObject({ ok: true });
    const features = extractHistory(new RuleBasedExtractor(), {
      statement,
      applicant: {
        ekycName: statement.accountHolderName,
        applicationDate: addDays(statement.periodEnd, 1),
        accountReusedByOtherApplicant: false,
      },
    });
    const result = scoreDirect({
      statement,
      features,
      requested: 5_000_000,
      termMonths: 3,
      defaultedBefore: false,
      externalCheck: externalCheckOf(credit),
      qrisMonths: monthsOf(data),
    });
    expect([result.rejectReason === null, result.grade]).toEqual([
      expected.passes,
      expected.grade,
    ]);
  });
});
