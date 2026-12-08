import { addDays } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { generatePrivateKey } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { directLoans } from "../db/schema";
import type { ZkFetcher } from "../integrations/reclaim";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { DIRECT_OVERRIDES, sample, verifyIdentity } from "../test/direct";
import {
  RECLAIM_CONFIG,
  RECLAIM_ORIGIN,
  signZkFetchProof,
} from "../test/proofs";

const WARUNG = "did:privy:warung";
const BANK_LINK = `${RECLAIM_ORIGIN}/bank/api/statement?variant=warung_qris_lancar&seed=1&t=tok`;
const QRIS_LINK = `${RECLAIM_ORIGIN}/qris/api/settlements?variant=warung_qris_lancar&seed=1&t=tok`;
const IDEB_LINK = `${RECLAIM_ORIGIN}/ideb/api/report?variant=warung_qris_lancar&seed=1&t=tok`;

let prove: ZkFetcher["prove"] = () => Promise.reject(new Error("not set"));
let t: TestApp;
beforeAll(async () => {
  t = await testApp(
    { ...DIRECT_OVERRIDES, reclaim: RECLAIM_CONFIG },
    TEST_NOW_MS,
    undefined,
    { zkFetch: { prove: (...args) => prove(...args) } },
  );
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

async function apply(ekycName?: string): Promise<string> {
  await verifyIdentity(t, WARUNG, ekycName);
  const response = await t.call(WARUNG, "POST", "/direct-loans", {
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount: 5_000_000,
    tenorDays: 28,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

const post = (id: string, body: unknown) =>
  t.call(WARUNG, "POST", `/direct-loans/${id}/source-link`, body);

describe("POST /direct-loans/:id/source-link", () => {
  it("proves the pasted bank link and scores the request", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, {
      link: BANK_LINK,
      qrisLink: QRIS_LINK,
      dataConsent: true,
    });
    expect(response.status).toBe(200);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
  });

  it("does not hold the sample account's made-up owner name against the borrower", async () => {
    const id = await apply("Budi Santoso");
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, {
      link: BANK_LINK,
      qrisLink: QRIS_LINK,
      dataConsent: true,
    });
    expect(response.status).toBe(200);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.rejectReason).not.toBe("ANOMALY");
  });

  it("reads a credit history pasted first into the score", async () => {
    const id = await apply();
    const fetched: string[] = [];
    prove = (kind, url, binding) => {
      fetched.push(kind);
      return signZkFetchProof(sample(), kind, url.toString(), binding);
    };
    const first = await post(id, {
      kind: "ideb",
      link: IDEB_LINK,
      dataConsent: true,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "waiting", missing: "bank" });
    const mid = await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`);
    expect(await mid.json()).toMatchObject({ ideb: "received" });
    const scored = await post(id, {
      link: BANK_LINK,
      qrisLink: QRIS_LINK,
      dataConsent: true,
    });
    expect(scored.status).toBe(200);
    expect(fetched).toEqual(["ideb", "bank", "qris"]);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
    const after = await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`);
    expect(await after.json()).toMatchObject({ ideb: "received" });
  });

  it("proves a credit history sent along with the bank and QRIS at the same time", async () => {
    const id = await apply();
    const started: string[] = [];
    let allStarted: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    prove = async (kind, url, binding) => {
      started.push(kind);
      if (started.length === 3) allStarted();
      // Each proof ends only once all three have begun: one after another would hang.
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("proved one at a time")), 2_000),
        ),
      ]);
      return signZkFetchProof(sample(), kind, url.toString(), binding);
    };
    const scored = await post(id, {
      link: BANK_LINK,
      qrisLink: QRIS_LINK,
      dataConsent: true,
      extras: { ideb: IDEB_LINK },
    });
    expect(scored.status).toBe(200);
    expect([...started].sort()).toEqual(["bank", "ideb", "qris"]);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
    const after = await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`);
    expect(await after.json()).toMatchObject({ ideb: "received" });
  });

  it("refuses extras sent with an extra source", async () => {
    const id = await apply();
    const response = await post(id, {
      kind: "ideb",
      link: IDEB_LINK,
      dataConsent: true,
      extras: { payroll: IDEB_LINK },
    });
    expect(response.status).toBe(400);
  });

  it("names a link pasted in another source's box", async () => {
    const id = await apply();
    const response = await post(id, {
      kind: "ideb",
      link: BANK_LINK,
      dataConsent: true,
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "SOURCE_LINK_WRONG_SOURCE",
    });
  });

  it("takes the two links one at a time and scores after the second", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const first = await post(id, {
      kind: "bank",
      link: BANK_LINK,
      dataConsent: true,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "waiting", missing: "qris" });
    const mid = await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`);
    expect(await mid.json()).toEqual({
      bank: "received",
      qris: "none",
      invoice: "none",
      payroll: "none",
      ideb: "none",
    });

    const second = await post(id, {
      kind: "qris",
      link: QRIS_LINK,
      dataConsent: true,
    });
    expect(second.status).toBe(200);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
  });

  it("scores from the bank alone when the borrower goes on without QRIS", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, {
      kind: "bank",
      link: BANK_LINK,
      dataConsent: true,
      withoutQris: true,
    });
    expect(response.status).toBe(200);
    const [row] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
    // Skipping QRIS is allowed, so it is not the reason for a refusal.
    expect(row?.rejectReason).not.toBe("QRIS_REQUIRED");
  });

  it("still waits for the bank when only the QRIS link comes", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, {
      kind: "qris",
      link: QRIS_LINK,
      dataConsent: true,
      withoutQris: true,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "waiting",
      missing: "bank",
    });
  });

  it("lets the borrower send the links again after a refused score", async () => {
    const id = await apply();
    const { statement, ...rest } = sample();
    const { accountOpenedAt: _opened, ...base } = statement;
    const old = {
      ...rest,
      statement: {
        ...base,
        periodStart: addDays(base.periodStart, -40),
        periodEnd: addDays(base.periodEnd, -40),
        transactions: base.transactions.map((row) => ({
          ...row,
          date: addDays(row.date, -40),
        })),
      },
    };
    prove = (kind, url, binding) =>
      signZkFetchProof(
        old as ReturnType<typeof sample>,
        kind,
        url.toString(),
        binding,
      );
    await post(id, { kind: "bank", link: BANK_LINK, dataConsent: true });
    const refused = await post(id, {
      kind: "qris",
      link: QRIS_LINK,
      dataConsent: true,
    });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "STALE_DATA",
    );
    // Nothing is kept, so neither source may show as "in".
    const after = await t.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`);
    expect(await after.json()).toEqual({
      bank: "none",
      qris: "none",
      invoice: "none",
      payroll: "none",
      ideb: "none",
    });
  });

  it("refuses a bank link sent as the QRIS one", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, {
      kind: "qris",
      link: BANK_LINK,
      dataConsent: true,
    });
    expect(response.status).toBe(422);
  });

  it("cannot score a request without the QRIS link", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await post(id, { link: BANK_LINK, dataConsent: true });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: string }).error).toBe(
      "INCOMPLETE_QRIS_EVIDENCE",
    );
  });

  it("needs the borrower's consent to read the data", async () => {
    const id = await apply();
    prove = () => Promise.reject(new Error("must not be called"));
    const response = await post(id, { link: BANK_LINK });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe(
      "CONSENT_REQUIRED",
    );
  });

  it("refuses a link to another origin before anything is fetched", async () => {
    const id = await apply();
    let called = false;
    prove = () => {
      called = true;
      return Promise.reject(new Error("must not be called"));
    };
    const response = await post(id, {
      link: "https://evil.example/bank/api/statement?t=x",
      dataConsent: true,
    });
    expect(response.status).toBe(422);
    expect(called).toBe(false);
  });

  it("refuses a proof from an attestor we do not trust", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding, {
        key: generatePrivateKey(),
      });
    const response = await post(id, { link: BANK_LINK, dataConsent: true });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: string }).error).toBe(
      "UNTRUSTED_WITNESS",
    );
  });

  it("answers 404 to someone else's request", async () => {
    const id = await apply();
    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const response = await t.call(
      "did:privy:other",
      "POST",
      `/direct-loans/${id}/source-link`,
      { link: BANK_LINK, dataConsent: true },
    );
    expect(response.status).toBe(404);
  });
});

describe("a slow pasted link", () => {
  let slow: TestApp;
  beforeAll(async () => {
    slow = await testApp(
      { ...DIRECT_OVERRIDES, reclaim: RECLAIM_CONFIG },
      TEST_NOW_MS,
      undefined,
      {
        zkFetch: { prove: (...args) => prove(...args) },
        sourceLinkWaitMs: 20,
      },
    );
  });
  afterAll(async () => {
    await slow.close();
  });
  beforeEach(async () => {
    await slow.reset();
  });

  async function applySlow(): Promise<string> {
    await verifyIdentity(slow, WARUNG);
    const response = await slow.call(WARUNG, "POST", "/direct-loans", {
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok dagangan",
      amount: 5_000_000,
      tenorDays: 28,
    });
    return ((await response.json()) as { id: string }).id;
  }
  const progress = async (id: string) =>
    (await (
      await slow.call(WARUNG, "GET", `/direct-loans/${id}/reclaim`)
    ).json()) as Record<string, string>;
  const both = {
    link: BANK_LINK,
    qrisLink: QRIS_LINK,
    dataConsent: true,
  };

  it("is read in the background and scores the request when done", async () => {
    const id = await applySlow();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    prove = async (kind, url, binding) => {
      await gate;
      return signZkFetchProof(sample(), kind, url.toString(), binding);
    };
    const sent = await slow.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/source-link`,
      both,
    );
    expect(sent.status).toBe(202);
    expect(await sent.json()).toEqual({ status: "reading" });
    const during = await progress(id);
    expect(during).toMatchObject({ bank: "reading", qris: "reading" });
    expect(during.readingSince).toBeDefined();
    // One read at a time.
    const again = await slow.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/source-link`,
      both,
    );
    expect(again.status).toBe(409);

    release();
    await slow.settle();
    const [row] = await slow.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.incomeClaimId).not.toBeNull();
    const after = await progress(id);
    expect(after.readingSince).toBeUndefined();
    expect(after.failure).toBeUndefined();
  });

  it("keeps the reason of a background read that failed, and takes the links again", async () => {
    const id = await applySlow();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    prove = async () => {
      await gate;
      throw new Error("site answered 401");
    };
    const sent = await slow.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/source-link`,
      both,
    );
    expect(sent.status).toBe(202);
    release();
    await slow.settle();
    expect(await progress(id)).toMatchObject({
      bank: "failed",
      failure: "SOURCE_LINK_EXPIRED",
    });

    prove = (kind, url, binding) =>
      signZkFetchProof(sample(), kind, url.toString(), binding);
    const retry = await slow.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/source-link`,
      both,
    );
    // Answered at once, or read in the background on a slow machine.
    expect([200, 202]).toContain(retry.status);
    await slow.settle();
    expect((await progress(id)).failure).toBeUndefined();
  });
});
