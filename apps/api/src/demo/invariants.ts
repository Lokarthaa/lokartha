import { ReconciliationList } from "@lokartha/shared";
import { isNotNull } from "drizzle-orm";
import { getAddress } from "viem";
import { koperasi } from "../db/schema";
import { ensure } from "../devkit/ensure";
import { assertLedgerConsistent } from "../fiat/ledger";
import { ADMIN_DID } from "../test/app";
import type { DemoStack } from "./stack";
import { ensureEscrowMatchesCash, read, send } from "./steps";

/**
 * What must hold when the scenarios are done, whatever they did: the ledger
 * adds up, every koperasi's escrow equals the cash its pool holds, and a
 * reconciliation over all koperasi leaves no alarm open.
 */
export async function ensureGlobalInvariants(stack: DemoStack): Promise<void> {
  const { flow } = stack;
  await assertLedgerConsistent(flow.t.db);
  const pools = await flow.t.admin
    .select({
      id: koperasi.id,
      slug: koperasi.slug,
      pool: koperasi.poolAddress,
    })
    .from(koperasi)
    .where(isNotNull(koperasi.poolAddress));
  for (const { id, slug, pool } of pools) {
    if (pool === null) continue;
    await ensureEscrowMatchesCash(
      flow,
      { koperasiId: id, pool: getAddress(pool) },
      `the escrow of ${slug} against its pool's cash`,
    );
  }
  await send(
    flow,
    ADMIN_DID,
    "/admin/reconciliation/run",
    {},
    200,
    "reconcile every koperasi",
  );
  const { alarms } = ReconciliationList.parse(
    await read(
      flow,
      ADMIN_DID,
      "/admin/reconciliation?alarms=open",
      "read the open alarms",
    ),
  );
  ensure(
    alarms.length === 0,
    `the reconciliation left alarms open: ${alarms.map(({ kind }) => kind).join(", ")}`,
  );
}
