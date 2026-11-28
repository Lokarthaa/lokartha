import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { DIRECT_OVERRIDES, sample } from "../test/direct";
import { signProof } from "../test/proofs";

let t: TestApp;
beforeAll(async () => {
  t = await testApp(DIRECT_OVERRIDES);
});
afterAll(async () => {
  await t.close();
});

describe("demo bank proof", () => {
  it("lists a demo-verified request for lenders", async () => {
    const did = "did:privy:demo-borrower";
    await t.call(did, "POST", "/identity/demo", {});
    const created = await t.call(did, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    expect(created.status).toBe(201);
    const loan = (await created.json()) as { id: string };
    const binding = (await (
      await t.call(did, "GET", `/direct-loans/${loan.id}/demo/binding`)
    ).json()) as { applicationRef: string; applicantRef: string };
    const proof = await signProof(
      sample("warung_qris_lancar"),
      "bank",
      binding,
      { timestampS: Math.floor(TEST_NOW_MS / 1000) - 60 },
    );
    const qrisProof = await signProof(
      sample("warung_qris_lancar"),

      "qris",

      binding,

      { timestampS: Math.floor(TEST_NOW_MS / 1000) - 60 },
    );

    const scored = await t.call(
      did,

      "POST",

      `/direct-loans/${loan.id}/demo/proof`,

      { proof, qrisProof, dataConsent: true },
    );
    expect(scored.status).toBe(200);
    expect(await scored.json()).toMatchObject({
      status: "offered",
      grade: "A",
    });
  });

  it("lets another demo user reuse the sample bank account", async () => {
    const did = "did:privy:demo-second";
    await t.call(did, "POST", "/identity/demo", {});
    const created = await t.call(did, "POST", "/direct-loans", {
      businessName: "Kios Pak Budi",
      purpose: "Tambah stok",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const loan = (await created.json()) as { id: string };
    const binding = (await (
      await t.call(did, "GET", `/direct-loans/${loan.id}/demo/binding`)
    ).json()) as { applicationRef: string; applicantRef: string };
    const proof = await signProof(
      sample("warung_qris_lancar"),
      "bank",
      binding,
      { timestampS: Math.floor(TEST_NOW_MS / 1000) - 60 },
    );
    const scored = await t.call(
      did,
      "POST",
      `/direct-loans/${loan.id}/demo/proof`,
      {
        proof,
        qrisProof: await signProof(
          sample("warung_qris_lancar"),
          "qris",
          binding,
          {
            timestampS: Math.floor(TEST_NOW_MS / 1000) - 60,
          },
        ),
        dataConsent: true,
      },
    );
    expect(scored.status).toBe(200);
    expect(await scored.json()).toMatchObject({
      status: "offered",
      rejectReason: null,
    });
  });
});

describe("permission to read the data", () => {
  it("is needed before anything is read", async () => {
    const did = "did:privy:no-consent";
    await t.call(did, "POST", "/identity/demo", {});
    const created = await t.call(did, "POST", "/direct-loans", {
      businessName: "Warung",
      purpose: "Stok",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const { id } = (await created.json()) as { id: string };
    const response = await t.call(
      did,
      "POST",
      `/direct-loans/${id}/demo/proof`,
      { proof: {} },
    );
    expect([response.status, await response.json()]).toEqual([
      409,
      { error: "CONSENT_REQUIRED" },
    ]);
  });
});

describe("demo credit history check", () => {
  async function request(did: string) {
    await t.call(did, "POST", "/identity/demo", {});
    const created = await t.call(did, "POST", "/direct-loans", {
      businessName: "Warung",
      purpose: "Stok",
      amount: 5_000_000,
      tenorDays: 28,
    });
    const { id } = (await created.json()) as { id: string };
    const binding = (await (
      await t.call(did, "GET", `/direct-loans/${id}/demo/binding`)
    ).json()) as { applicationRef: string; applicantRef: string };
    return { id, binding };
  }
  const sign = (
    shop: "warung_qris_lancar" | "warung_kol3_arus_kas_bagus",
    kind: "bank" | "ideb" | "qris",
    binding: { applicationRef: string; applicantRef: string },
  ) =>
    signProof(sample(shop), kind, binding, {
      timestampS: Math.floor(TEST_NOW_MS / 1000) - 60,
    });
  const send = (did: string, id: string, body: object) =>
    t.call(did, "POST", `/direct-loans/${id}/demo/proof`, {
      dataConsent: true,
      ...body,
    });

  it.each([
    ["warung_qris_lancar", { status: "offered", rejectReason: null }],
    [
      "warung_kol3_arus_kas_bagus",
      { status: "rejected", grade: "D", rejectReason: "ARREARS" },
    ],
  ] as const)("scores %s with its credit report", async (shop, expected) => {
    const did = `did:privy:credit-${shop}`;
    const { id, binding } = await request(did);
    const response = await send(did, id, {
      proof: await sign(shop, "bank", binding),
      creditProof: await sign(shop, "ideb", binding),
      qrisProof: await sign(shop, "qris", binding),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(expected);
  });

  it("rejects a credit report made for another request, or of another kind", async () => {
    const mine = await request("did:privy:credit-mine");
    const other = await request("did:privy:credit-other");
    const bank = await sign("warung_qris_lancar", "bank", mine.binding);
    for (const [creditProof, error] of [
      [
        await sign("warung_qris_lancar", "ideb", other.binding),
        "WRONG_APPLICATION",
      ],
      [bank, "INCOMPLETE"],
    ] as const) {
      const response = await send("did:privy:credit-mine", mine.id, {
        proof: bank,
        creditProof,
      });
      expect([response.status, await response.json()]).toEqual([
        422,
        { error },
      ]);
    }
  });
});
