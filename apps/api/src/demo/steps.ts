import { fromUnits } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { fiatAccounts } from "../db/schema";
import { ensure, ensureEqual, ensureStatus } from "../devkit/ensure";
import {
  type Applied,
  json,
  type LoanFlow,
  type PoolSetup,
} from "../devkit/loan-flow";
import type { SimDayResult } from "../services/sim-day";
import { ADMIN_DID } from "../test/app";

/** A verification code shown to the reader: the start and end of a transaction hash. */
export function shortCode(hash: string | null | undefined): string {
  return hash ? `${hash.slice(0, 10)}...${hash.slice(-6)}` : "(belum ada)";
}

interface Advanced {
  days: SimDayResult[];
}

function dayChecked(day: SimDayResult): SimDayResult {
  ensure(
    day.failed.length === 0,
    `the day failed for ${day.failed.join(", ")}`,
  );
  return day;
}

/** Runs the simulated day the clock is on. */
export async function runToday(flow: LoanFlow): Promise<SimDayResult> {
  const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
  await ensureStatus(response, 200, "run the simulated day");
  return dayChecked(await json<SimDayResult>(response));
}

/** Moves the clock one day on and runs that day. */
export async function runNextDay(flow: LoanFlow): Promise<SimDayResult> {
  const response = await flow.t.call(
    ADMIN_DID,
    "POST",
    "/admin/sim/advance?runDay=true",
    { days: 1 },
  );
  await ensureStatus(response, 200, "advance one simulated day");
  const [day, ...more] = (await json<Advanced>(response)).days;
  ensure(day !== undefined && more.length === 0, "expected exactly one day");
  return dayChecked(day);
}

/** The borrower pays `amount` Rupiah toward the loan by hand, and the payment is confirmed on chain. */
export async function payManually(
  flow: LoanFlow,
  applied: Applied,
  amount: number,
): Promise<void> {
  const response = await flow.t.call(
    applied.did,
    "POST",
    `/loans/${applied.applicationId}/payments`,
    { amount },
  );
  await ensureStatus(response, 202, "manual payment");
  await flow.drainAll();
}

/** The koperasi's escrow balance in Rupiah (zero while it has no account yet). */
export async function escrowOf(
  flow: LoanFlow,
  koperasiId: string,
): Promise<number> {
  const [row] = await flow.t.db
    .select({ balance: fiatAccounts.balance })
    .from(fiatAccounts)
    .where(
      and(
        eq(fiatAccounts.ownerKind, "koperasi_escrow"),
        eq(fiatAccounts.koperasiId, koperasiId),
      ),
    );
  return row?.balance ?? 0;
}

/** Throws unless the koperasi's escrow equals the cash its pool holds. */
export async function ensureEscrowMatchesCash(
  flow: LoanFlow,
  setup: Pick<PoolSetup, "koperasiId" | "pool">,
  what = "the escrow against the pool's cash",
): Promise<number> {
  const cash = fromUnits(await flow.idleCash(setup.pool));
  ensureEqual(await escrowOf(flow, setup.koperasiId), cash, what);
  return cash;
}

/** A GET that must answer 200, read as JSON. */
export async function read<T>(
  flow: LoanFlow,
  did: string,
  path: string,
  what: string,
): Promise<T> {
  const response = await flow.t.call(did, "GET", path);
  await ensureStatus(response, 200, what);
  return json<T>(response);
}

/** A POST that must answer `status`, read as JSON. */
export async function send<T>(
  flow: LoanFlow,
  did: string,
  path: string,
  body: unknown,
  status: number,
  what: string,
): Promise<T> {
  const response = await flow.t.call(did, "POST", path, body);
  await ensureStatus(response, status, what);
  return json<T>(response);
}
