import { toUnits } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import {
  type Address,
  getAddress,
  type Hex,
  keccak256,
  stringToBytes,
} from "viem";
import { loanIdOf } from "../chain/ids";
import { applications, loanTerms } from "../db/schema";
import type { FiatBridge } from "../fiat/bridge";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobReceipt, type JobRow } from "../relayer/jobs";
import { audit } from "./audit";

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The single-use reference of the burn that follows a disbursement. */
export const burnRefOf = (loanId: Hex): Hex =>
  keccak256(stringToBytes(`burn:${loanId}`));

interface LoanFacts {
  applicationId: string;
  loanId: Hex;
  pool: Address;
  principal: number;
  offRampRef: Hex;
}

/** The application of a loan job and the terms the borrower confirmed for it. */
async function loanFacts(
  tx: Parameters<JobHandler>[0],
  job: JobRow,
): Promise<LoanFacts> {
  if (!job.applicationId) throw new Error(`${job.kind} job has no application`);
  const [row] = await tx
    .select({
      applicationRef: applications.applicationRef,
      principal: loanTerms.principal,
      offRampRef: loanTerms.offRampRef,
    })
    .from(applications)
    .innerJoin(loanTerms, eq(loanTerms.applicationId, applications.id))
    .where(eq(applications.id, job.applicationId));
  if (!row) throw new Error(`${job.kind} job has no confirmed terms`);
  return {
    applicationId: job.applicationId,
    loanId: loanIdOf(row.applicationRef),
    // The pool is the contract the job called, which no other contract can stand in for.
    pool: getAddress(job.toAddress),
    principal: row.principal,
    offRampRef: row.offRampRef as Hex,
  };
}

/** The first log of `eventName` that `address` emitted and whose arguments `matches`. */
function emitted(
  receipt: JobReceipt,
  address: Address,
  eventName: string,
  matches: (args: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  const log = receipt.logs.find(
    (item) =>
      lower(item.address) === lower(address) &&
      item.eventName === eventName &&
      isRecord(item.args) &&
      matches(item.args),
  );
  return log && isRecord(log.args) ? log.args : undefined;
}

/**
 * Runs when the pool's `confirmTerms` is confirmed: its own `TermsConfirmed`
 * event must name this loan with the commitment the job carried. Then the
 * pool's `disburse` is queued, with the reference of the borrower's account.
 */
export const termsConfirmed: JobHandler = async (tx, job, receipt) => {
  const facts = await loanFacts(tx, job);
  const commitment = Array.isArray(job.args) ? job.args[1] : undefined;
  const event = emitted(
    receipt,
    facts.pool,
    "TermsConfirmed",
    (args) =>
      lower(args.loanId) === facts.loanId &&
      lower(args.termsCommitment) === lower(commitment),
  );
  if (!event) throw new Error("no matching TermsConfirmed event");
  await enqueue(tx, {
    kind: "disburse",
    idempotencyKey: `disburse:${facts.applicationId}`,
    sender: "relayer",
    address: facts.pool,
    abi: "koperasiPool",
    functionName: "disburse",
    args: [facts.loanId, facts.offRampRef],
    applicationId: facts.applicationId,
  });
};

/**
 * Runs when the pool's `disburse` is confirmed: its `LoanDisbursed` event must
 * name this loan with the confirmed principal. The application becomes
 * `active`, and the bridge is told to burn the tokens the pool sent to the
 * off-ramp (the receipt's own `Transfer` of that amount from the pool names
 * the off-ramp, which the pool takes from its governance).
 */
export const disburseConfirmed =
  (token: Address): JobHandler =>
  async (tx, job, receipt) => {
    const facts = await loanFacts(tx, job);
    const principalUnits = toUnits(facts.principal);
    const event = emitted(
      receipt,
      facts.pool,
      "LoanDisbursed",
      (args) =>
        lower(args.loanId) === facts.loanId &&
        String(args.principal) === principalUnits.toString() &&
        lower(args.offRampRef) === lower(facts.offRampRef),
    );
    if (!event) throw new Error("no matching LoanDisbursed event");
    const payout = receipt.logs.find(
      (log) =>
        lower(log.address) === lower(token) &&
        log.eventName === "Transfer" &&
        isRecord(log.args) &&
        lower(log.args.from) === lower(facts.pool) &&
        String(log.args.value) === principalUnits.toString(),
    );
    const offRamp =
      payout && isRecord(payout.args) ? payout.args.to : undefined;
    if (typeof offRamp !== "string") {
      throw new Error("no payout to the off-ramp in the disbursement");
    }

    const [moved] = await tx
      .update(applications)
      .set({ status: "active" })
      .where(
        and(
          eq(applications.id, facts.applicationId),
          eq(applications.status, "approved"),
        ),
      )
      .returning({ id: applications.id });
    if (!moved)
      throw new Error("disbursed an application that is not approved");
    await enqueue(tx, {
      kind: "burnFrom",
      idempotencyKey: `burn:${facts.applicationId}`,
      sender: "bridge",
      address: token,
      abi: "mockIdrx",
      functionName: "burnFrom",
      args: [
        facts.pool,
        getAddress(offRamp),
        principalUnits,
        burnRefOf(facts.loanId),
      ],
      applicationId: facts.applicationId,
    });
    await audit(tx, {
      actorUserId: null,
      action: "loan.disbursed",
      objectType: "application",
      objectId: facts.applicationId,
      meta: { applicationId: facts.applicationId, jobId: job.id },
    });
  };

/**
 * Runs when the bridge's `burnFrom` is confirmed: the borrower's Rupiah
 * account is credited, if and only if the fiat bridge finds the burn event of
 * this very job in its receipt.
 */
export const burnConfirmed =
  (bridge: FiatBridge): JobHandler =>
  async (tx, job) => {
    const row = await bridge.creditOffRamp(tx, job.id);
    await audit(tx, {
      actorUserId: null,
      action: "fiat.credited",
      objectType: "application",
      objectId: job.applicationId ?? row.id,
      meta: { ledgerId: row.id, jobId: job.id, kind: row.kind },
    });
  };
