import { isNotNull } from "drizzle-orm";
import { getAddress } from "viem";
import { koperasi } from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import type { DemoStack } from "./stack";
import { ensureEscrowMatchesCash } from "./steps";

/**
 * What must hold when the scenarios are done, whatever they did: the ledger
 * adds up, and every koperasi's escrow equals the cash its pool holds.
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
}
