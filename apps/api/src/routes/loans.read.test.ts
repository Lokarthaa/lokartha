import { randomUUID } from "node:crypto";
import { fromUnits, koperasiPoolAbi, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { loanIdOf } from "../chain/ids";
import {
  koperasi,
  koperasiMembers,
  relayerJobs,
  repayments,
} from "../db/schema";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  createLoanFlow,
  json,
  type LoanFlow,
} from "../test/loan-flow";
import { type LoanRead, LoanReadSchema } from "./loans";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const REASON = "Usaha terdampak banjir, butuh jadwal yang lebih ringan";
const DAY_MS = 86_400_000;

describe.skipIf(skip)("GET /loans/:applicationId", () => {
  let chain: TestChain;
  let flow: LoanFlow;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain, { allowSimClock: true });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  // Tests that advance days move the chain's clock too: each gets the chain as it was.
  let snapshot: unknown;
  beforeEach(async () => {
    snapshot = await chainRpc("evm_snapshot", []);
    await flow.t.reset();
  });
  afterEach(async () => {
    await chainRpc("evm_revert", [snapshot]);
  });
  const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      flow.clients.public.request as unknown as (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });

  const read = (did: string | null, applicationId: string) =>
    flow.t.call(did, "GET", `/loans/${applicationId}`);
  const readOk = async (did: string, applied: Applied): Promise<LoanRead> => {
    const response = await read(did, applied.applicationId);
    expect(response.status).toBe(200);
    return LoanReadSchema.parse(await json(response));
  };
  const runDay = async (): Promise<void> => {
    const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
    expect(response.status).toBe(200);
  };

  it("gives the borrower what the chain holds, in Rupiah", async () => {
    const { applied, principal } = await flow.activeLoan("read-values");
    const loan = await flow.loanOf(applied);
    const dpd = await flow.clients.public.readContract({
      address: applied.pool,
      abi: koperasiPoolAbi,
      functionName: "daysPastDue",
      args: [loanIdOf(applied.applicationRef)],
    });

    const view = await readOk(applied.did, applied);

    expect(view).toEqual({
      applicationId: applied.applicationId,
      status: "Active",
      principal,
      totalDue: fromUnits(loan.totalDue),
      paid: 0,
      weeklyInstallment: fromUnits(loan.weeklyInstallment),
      scheduleStart: new Date(Number(loan.scheduleStart) * 1000).toISOString(),
      scheduleWeeks: loan.scheduleWeeks,
      daysPastDue: Number(dpd),
      restructureCount: 0,
      principalRepaid: 0,
      principalRepaidUnits: "0",
      writtenDown: 0,
      remainingPrincipal: principal,
      remainingPrincipalUnits: toUnits(principal).toString(),
      remainingDue: fromUnits(loan.totalDue),
      payments: [],
      collectionStage: null,
    });
    expect(view.principal).toBe(fromUnits(loan.principal));
  });

  it("lists every payment, newest first, with the day of a QRIS split", async () => {
    const { applied } = await flow.activeLoan("read-payments");
    const loan = await flow.loanOf(applied);
    const installment = fromUnits(loan.weeklyInstallment);
    const paid = await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: installment },
    );
    expect(paid.status).toBe(202);
    await flow.drainAll();
    const simDay = Math.floor(flow.t.clock.nowMs() / DAY_MS) - 3;
    const splitId = randomUUID();
    await flow.t.admin.insert(repayments).values({
      id: splitId,
      applicationId: applied.applicationId,
      source: "qris_split",
      amount: 12_345,
      paymentRef: `test-${splitId}`,
      status: "rejected",
      simDay,
      // Rows are stamped by the database clock: older than the payment above.
      createdAt: new Date(Date.now() - 3_600_000),
    });
    const [manual] = await flow.t.db
      .select()
      .from(repayments)
      .where(eq(repayments.source, "va_manual"));

    const view = await readOk(applied.did, applied);

    expect(view.paid).toBe(installment);
    expect(view.remainingDue).toBe(fromUnits(loan.totalDue) - installment);
    expect(view.payments).toEqual([
      {
        id: manual?.id,
        source: "va_manual",
        amount: installment,
        status: "settled",
        createdAt: expect.any(String),
      },
      {
        id: splitId,
        source: "qris_split",
        amount: 12_345,
        status: "rejected",
        simDay: new Date(simDay * DAY_MS).toISOString().slice(0, 10),
        createdAt: expect.any(String),
      },
    ]);
    expect(view.payments[0]).not.toHaveProperty("simDay");
  });

  it("holds what is on its way against what is still due", async () => {
    const { applied } = await flow.activeLoan("read-inflight");
    const loan = await flow.loanOf(applied);
    const installment = fromUnits(loan.weeklyInstallment);
    await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: installment },
    );

    const view = await readOk(applied.did, applied);

    expect(view.paid).toBe(0);
    expect(view.payments).toHaveLength(1);
    expect(view.payments[0]?.status).toBe("minting");
    expect(view.remainingDue).toBe(fromUnits(loan.totalDue) - installment);
  });

  it("shows a payment whose mint reverted as rejected and does not count it as due", async () => {
    const { applied } = await flow.activeLoan("read-reverted");
    const loan = await flow.loanOf(applied);
    const installment = fromUnits(loan.weeklyInstallment);
    const paid = await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: installment },
    );
    expect(paid.status).toBe(202);
    const [row] = await flow.t.db
      .select()
      .from(repayments)
      .where(eq(repayments.applicationId, applied.applicationId));
    if (!row?.relayerJobId) throw new Error("no payment on its way");
    // On its way, it is held against what is due.
    expect((await readOk(applied.did, applied)).remainingDue).toBe(
      fromUnits(loan.totalDue) - installment,
    );

    // The chain reverts the mint; nothing has marked the payment yet.
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted" })
      .where(eq(relayerJobs.id, row.relayerJobId));

    const view = await readOk(applied.did, applied);
    expect(view.payments.map((payment) => payment.status)).toEqual([
      "rejected",
    ]);
    expect(view.paid).toBe(0);
    expect(view.remainingDue).toBe(fromUnits(loan.totalDue));
    // Reading changes nothing: the row is as it was.
    const [after] = await flow.t.db
      .select()
      .from(repayments)
      .where(eq(repayments.id, row.id));
    expect(after?.status).toBe("minting");
  });

  it("is a 404 for staff whose membership is not active", async () => {
    const { applied } = await flow.activeLoan("read-inactive");
    await flow.t.admin
      .update(koperasiMembers)
      .set({ status: "pending" })
      .where(eq(koperasiMembers.koperasiId, applied.koperasiId));
    for (const did of [
      applied.officerDid,
      applied.managerDid,
      applied.supervisorDid,
    ]) {
      const response = await read(did, applied.applicationId);
      expect(response.status).toBe(404);
      expect(await json(response)).toEqual({ error: "NOT_FOUND" });
    }
  });

  it("says the pool is not ready when the koperasi has none", async () => {
    const { applied } = await flow.activeLoan("read-nopool");
    await flow.t.admin.update(koperasi).set({ poolAddress: null });
    for (const did of [applied.did, applied.officerDid]) {
      const response = await read(did, applied.applicationId);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "POOL_NOT_READY" });
    }
  });

  it("is readable by the staff of the koperasi, in any staff role", async () => {
    const { applied } = await flow.activeLoan("read-staff");
    for (const did of [
      applied.officerDid,
      applied.managerDid,
      applied.supervisorDid,
    ]) {
      expect((await readOk(did, applied)).applicationId).toBe(
        applied.applicationId,
      );
    }
  });

  it("is a 404 for another borrower, another koperasi's staff and bad ids", async () => {
    const { applied } = await flow.activeLoan("read-404");
    const stranger = await flow.apply(applied, "read-404-stranger");
    const other = await flow.provision("read-404-other");

    for (const did of [stranger.did, other.officerDid, other.managerDid]) {
      const response = await read(did, applied.applicationId);
      expect(response.status).toBe(404);
      expect(await json(response)).toEqual({ error: "NOT_FOUND" });
    }
    expect((await read(applied.did, randomUUID())).status).toBe(404);
    expect((await read(applied.did, "not-a-uuid")).status).toBe(404);
    expect((await read(null, applied.applicationId)).status).toBe(401);
  });

  it("is a 409 until the loan is disbursed", async () => {
    const { applied } = await flow.approvedLoan("read-approved");
    for (const did of [applied.did, applied.officerDid]) {
      const response = await read(did, applied.applicationId);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    }
  });

  it("shows the new schedule and the count of a restructured loan", async () => {
    const { applied } = await flow.activeLoan("read-restructured");
    await flow.advanceDays(42);
    await runDay();
    await flow.drainAll();
    const late = await readOk(applied.did, applied);
    expect(late).toMatchObject({
      status: "Active",
      daysPastDue: 35,
      collectionStage: "restructure_option",
    });

    await flow.recover(applied, "Restructure", {
      newWeeks: 6,
      reason: REASON,
    });

    const loan = await flow.loanOf(applied);
    const view = await readOk(applied.did, applied);
    expect(view).toMatchObject({
      status: "Restructured",
      restructureCount: 1,
      scheduleWeeks: 6,
      weeklyInstallment: fromUnits(loan.weeklyInstallment),
      scheduleStart: new Date(Number(loan.scheduleStart) * 1000).toISOString(),
      daysPastDue: 0,
      collectionStage: "current",
      remainingDue: fromUnits(loan.totalDue - loan.paid),
    });
    expect(view.weeklyInstallment).not.toBe(late.weeklyInstallment);
  });

  it("shows what a written-off loan has written down and what remains", async () => {
    const { applied, principal } = await flow.activeLoan("read-written-off");
    await flow.defaultLoan(applied);
    const defaulted = await readOk(applied.did, applied);
    expect(defaulted).toMatchObject({
      status: "Defaulted",
      writtenDown: 0,
      remainingPrincipal: principal,
    });

    const part = 500_000;
    await flow.recover(applied, "WriteDown", { amount: part });

    const view = await readOk(applied.officerDid, applied);
    expect(view).toMatchObject({
      status: "WrittenOff",
      writtenDown: part,
      remainingPrincipal: principal - part,
      remainingPrincipalUnits: toUnits(principal - part).toString(),
      daysPastDue: 0,
      collectionStage: "written_off",
    });
  });

  it("rounds a part of the principal down and keeps the exact units", async () => {
    const { applied } = await flow.activeLoan("read-units");
    // Interest takes its pro rata share of a payment: the principal part is not whole Rupiah.
    await flow.t.call(
      applied.did,
      "POST",
      `/loans/${applied.applicationId}/payments`,
      { amount: 100_001 },
    );
    await flow.drainAll();

    const after = await flow.loanOf(applied);
    expect(after.principalRepaid % 100n).not.toBe(0n);
    const view = await readOk(applied.did, applied);

    expect(view.principalRepaidUnits).toBe(after.principalRepaid.toString());
    expect(view.principalRepaid).toBe(Number(after.principalRepaid / 100n));
    const remaining =
      after.principal - after.principalRepaid - after.writtenDown;
    expect(view.remainingPrincipalUnits).toBe(remaining.toString());
    expect(view.remainingPrincipal).toBe(Number(remaining / 100n));
  });
});
