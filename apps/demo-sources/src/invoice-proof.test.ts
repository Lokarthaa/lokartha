import {
  BindingRef,
  generatePersona,
  INVOICE_SAMPLES,
  verifyInvoiceProof,
} from "@lokartha/shared";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { get, harness } from "./test-harness";

const binding = {
  applicationRef: BindingRef.parse("a".repeat(32)),
  applicantRef: BindingRef.parse("b".repeat(32)),
};

describe("a sample invoice proof", () => {
  const { app, config } = harness();
  const nowS = Math.floor((config.now?.() ?? Date.now()) / 1000);

  async function proofOf(body: object, loggedIn = true) {
    const login = await app.request("/bank/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        username: "warung_qris_lancar",
        password: config.loginPassword,
      }),
    });
    const cookie = login.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    return app.request("/bank/api/invoice-proof", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(loggedIn ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it.each(INVOICE_SAMPLES)(
    "signs %s for the account holder",
    async (sample) => {
      const response = await proofOf({ ...binding, sample });
      expect(response.status).toBe(200);
      const result = await verifyInvoiceProof(await response.json(), {
        ...binding,
        nowS,
        trustedWitnesses: [privateKeyToAccount(config.signerKeys.bank).address],
      });
      expect(result).toMatchObject({
        ok: true,
        invoice: {
          seller: {
            name: generatePersona("warung_qris_lancar", 1).statement
              .accountHolderName,
          },
        },
      });
    },
  );

  it("shows the same invoice on the e-Faktur page's data", async () => {
    const shown = (await (
      await get(app, "/efaktur/api/invoice?persona=warung_qris_lancar")
    ).json()) as { amount: number; status: string };
    expect(shown).toMatchObject({
      amount: 80_000_000,
      status: "BELUM_DIBAYAR",
    });
  });

  it("needs a signed-in account and a known sample", async () => {
    expect(
      (await proofOf({ ...binding, sample: "faktur_lancar" }, false)).status,
    ).toBe(401);
    expect((await proofOf({ ...binding, sample: "lain" })).status).toBe(400);
  });
});
