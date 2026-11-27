import { generatePersona } from "@lokartha/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { DIRECT_OVERRIDES } from "../test/direct";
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
      generatePersona("warung_qris_lancar", 1),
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
      },
    );
    expect(scored.status).toBe(200);
    expect(await scored.json()).toMatchObject({ status: "open", grade: "A" });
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
      generatePersona("warung_qris_lancar", 1),
      "bank",
      binding,
      { timestampS: Math.floor(TEST_NOW_MS / 1000) - 60 },
    );
    const scored = await t.call(
      did,
      "POST",
      `/direct-loans/${loan.id}/demo/proof`,
      { proof },
    );
    expect(scored.status).toBe(200);
    expect(await scored.json()).toMatchObject({
      status: "open",
      rejectReason: null,
    });
  });
});
