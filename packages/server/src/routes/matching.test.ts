/** Lender mandates and matching: a request that fits is funded without lenders browsing. */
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
import { directMatches } from "../db/schema";
import { type TestApp, testApp } from "../test/app";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
  proveIncome,
  verifyIdentity,
} from "../test/direct";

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

const WARUNG = "did:privy:warung";
const JT = 1_000_000;

const json = async <T>(response: Response): Promise<T> =>
  (await response.json()) as T;

interface Loan {
  id: string;
  status: string;
  aprBps: number;
  maxAprBps: number | null;
  amount: number;
  funded: number;
  grade: string | null;
}

const mandate = {
  minAprBps: 900,
  grades: ["A", "B"],
  maxPerLoan: 20 * JT,
  minTenorDays: 90,
  maxTenorDays: 1_080,
  allocation: 100 * JT,
  mode: "auto",
  accepted: true,
};

/** A verified lender with saldo and a saved mandate. */
async function lender(
  did: string,
  over: Partial<typeof mandate> = {},
  saldo = 100 * JT,
) {
  await demoIdentity(t, did);
  await giveMoney(t, did, saldo);
  const response = await t.call(did, "PUT", "/lender-mandate", {
    ...mandate,
    ...over,
  });
  expect(response.status).toBe(200);
  return json<{ minAprBps: number; minNetBps: number; used: number }>(response);
}

/** A scored request waiting for the borrower's yes. */
async function offered(maxAprBps = 1_000, amount = 5 * JT): Promise<Loan> {
  await verifyIdentity(t, WARUNG);
  const response = await t.call(WARUNG, "POST", "/direct-loans", {
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount,
    termMonths: 3,
    maxAprBps,
  });
  expect(response.status).toBe(201);
  const { id } = await json<Loan>(response);
  return (await proveIncome(t, id, { offerOnly: true })) as unknown as Loan;
}

const accept = async (id: string): Promise<Loan> => {
  const response = await t.call(WARUNG, "POST", `/direct-loans/${id}/accept`, {
    accept: true,
  });
  expect(response.status).toBe(200);
  return json<Loan>(response);
};

async function borrowerLoan(id: string): Promise<Loan> {
  const all = await json<{ borrowing: Loan[] }>(
    await t.call(WARUNG, "GET", "/direct-loans"),
  );
  const loan = all.borrowing.find((row) => row.id === id);
  if (!loan) throw new Error("loan not found");
  return loan;
}

interface MatchView {
  id: string;
  loanId: string;
  amount: number;
  aprBps: number;
  netBps: number;
  mode: string;
  status: string;
}
const matchesOf = async (did: string) =>
  json<MatchView[]>(await t.call(did, "GET", "/matches"));

describe("lender mandate", () => {
  it("is saved once per lender and shows what they keep after the fee", async () => {
    const saved = await lender("did:privy:a");
    expect(saved).toMatchObject({ minAprBps: 900, minNetBps: 750, used: 0 });
    const again = await t.call("did:privy:a", "PUT", "/lender-mandate", {
      ...mandate,
      minAprBps: 1_000,
    });
    expect(await json(again)).toMatchObject({ minAprBps: 1_000 });
    const read = await json<{ mandate: { minAprBps: number } }>(
      await t.call("did:privy:a", "GET", "/lender-mandate"),
    );
    expect(read.mandate.minAprBps).toBe(1_000);
  });

  it("needs the lender's agreement and sane limits", async () => {
    await demoIdentity(t, "did:privy:a");
    const { accepted: _, ...unagreed } = mandate;
    expect(
      (await t.call("did:privy:a", "PUT", "/lender-mandate", unagreed)).status,
    ).toBe(400);
    expect(
      (
        await t.call("did:privy:a", "PUT", "/lender-mandate", {
          ...mandate,
          allocation: 1 * JT,
        })
      ).status,
    ).toBe(400);
  });
});

describe("matching", () => {
  it("funds the brief's example: lender A fits, B's rate is too high, C wants another grade", async () => {
    await lender("did:privy:a", { minAprBps: 900 });
    await lender("did:privy:b", { minAprBps: 1_200 });
    await lender("did:privy:c", { grades: ["C"] });
    const loan = await offered(1_000);
    expect(loan).toMatchObject({ grade: "A", maxAprBps: 1_000 });

    const preview = await json<{
      aprBps: number;
      lenders: number;
      mandates: Array<{ minAprBps: number; reason: string | null }>;
    }>(await t.call(WARUNG, "GET", `/direct-loans/${loan.id}/match-preview`));
    expect(preview).toMatchObject({ aprBps: 900, lenders: 1 });
    expect(preview.mandates.map((m) => m.reason)).toEqual([
      null,
      "GRADE",
      "RATE",
    ]);

    await accept(loan.id);
    expect(await borrowerLoan(loan.id)).toMatchObject({
      status: "active",
      aprBps: 900,
      funded: 5 * JT,
    });
    expect(await matchesOf("did:privy:a")).toMatchObject([
      { amount: 5 * JT, aprBps: 900, netBps: 750, status: "funded" },
    ]);
    expect(await matchesOf("did:privy:b")).toEqual([]);
  });

  it("clears at the highest minimum among the lenders used", async () => {
    await lender("did:privy:a", { minAprBps: 800, maxPerLoan: 3 * JT });
    await lender("did:privy:c", { minAprBps: 950, maxPerLoan: 3 * JT });
    const loan = await offered(1_000);
    await accept(loan.id);
    expect(await borrowerLoan(loan.id)).toMatchObject({
      status: "active",
      aprBps: 950,
    });
    expect((await matchesOf("did:privy:a"))[0]).toMatchObject({
      amount: 3 * JT,
      aprBps: 950,
    });
    expect((await matchesOf("did:privy:c"))[0]).toMatchObject({
      amount: 2 * JT,
      aprBps: 950,
    });
  });

  it("lists with no rate when nobody fits, for the first lender to name one within the limit", async () => {
    const loan = await offered(1_000);
    await accept(loan.id);
    expect(await borrowerLoan(loan.id)).toMatchObject({
      status: "open",
      aprBps: null,
      rateBounds: { min: 750, max: 1_000 },
      // The most they can owe: at their own limit, not the book's 12%.
      totalDue: 5_083_566,
    });
    // A lender browsing may not name more than the borrower can pay.
    await demoIdentity(t, "did:privy:browser");
    await giveMoney(t, "did:privy:browser", 5 * JT);
    const tooHigh = await t.call(
      "did:privy:browser",
      "POST",
      `/direct-loans/${loan.id}/fund`,
      { amount: 1 * JT, riskAccepted: true, aprBps: 1_100 },
    );
    expect(tooHigh.status).toBe(422);
    expect(await json(tooHigh)).toMatchObject({ error: "RATE_OUT_OF_RANGE" });
    // A mandate saved later is matched against the waiting request.
    await lender("did:privy:late", { minAprBps: 850 });
    expect(await borrowerLoan(loan.id)).toMatchObject({ status: "active" });
  });

  it("holds the room for a manual lender, who funds it, declines it or lets it lapse", async () => {
    await lender("did:privy:m", { minAprBps: 800, mode: "manual" });
    const loan = await offered(1_000);
    await accept(loan.id);
    const [pending] = await matchesOf("did:privy:m");
    expect(pending).toMatchObject({ status: "pending", amount: 5 * JT });

    // A browsing lender cannot take the room held for the match.
    await demoIdentity(t, "did:privy:browse");
    await giveMoney(t, "did:privy:browse", 10 * JT);
    const taken = await t.call(
      "did:privy:browse",
      "POST",
      `/direct-loans/${loan.id}/fund`,
      { amount: 1 * JT, riskAccepted: true },
    );
    expect(taken.status).toBe(409);

    const approved = await t.call(
      "did:privy:m",
      "POST",
      `/matches/${pending?.id}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    expect(await borrowerLoan(loan.id)).toMatchObject({ status: "active" });
    expect((await matchesOf("did:privy:m"))[0]?.status).toBe("funded");
  });

  it("moves a declined or lapsed match on to the next mandate", async () => {
    await lender("did:privy:m", { minAprBps: 800, mode: "manual" });
    await lender("did:privy:n", { minAprBps: 800, mode: "manual" });
    await lender("did:privy:a", { minAprBps: 900 });
    const loan = await offered(1_000);
    await accept(loan.id);
    // The rate clears at the cheapest fitting mandate.
    expect((await borrowerLoan(loan.id)).aprBps).toBe(800);
    const [first] = await matchesOf("did:privy:m");
    await t.call("did:privy:m", "POST", `/matches/${first?.id}/decline`, {});
    // Next is n, who also accepts 8% (saved later, so second in line).
    const [second] = await matchesOf("did:privy:n");
    expect(second).toMatchObject({ status: "pending", aprBps: 800 });
    // n does not answer in time.
    await t.admin
      .update(directMatches)
      .set({ expiresAt: new Date(0) })
      .where(eq(directMatches.id, second?.id ?? ""));
    expect((await matchesOf("did:privy:n"))[0]?.status).toBe("expired");
    // a wanted 9%: the rate set at listing is 8%, so a does not fit.
    expect(await matchesOf("did:privy:a")).toEqual([]);
    expect((await borrowerLoan(loan.id)).status).toBe("open");
  });

  it("does not match a paused mandate or one without the money", async () => {
    await lender("did:privy:a", { minAprBps: 800 });
    await t.call("did:privy:a", "POST", "/lender-mandate/active", {
      active: false,
    });
    await lender("did:privy:poor", { minAprBps: 800 }, 1 * JT);
    const loan = await offered(1_000);
    await accept(loan.id);
    expect(await matchesOf("did:privy:a")).toEqual([]);
    // Only what is in saldo counts for auto mode.
    expect((await matchesOf("did:privy:poor"))[0]).toMatchObject({
      amount: 1 * JT,
      status: "funded",
    });
    expect((await borrowerLoan(loan.id)).funded).toBe(1 * JT);
  });
});
