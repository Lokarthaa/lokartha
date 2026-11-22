import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { rowsOf } from "../db/rows";
import { type FIAT_LEDGER_KINDS, fiatAccounts, fiatLedger } from "../db/schema";

export type LedgerRow = typeof fiatLedger.$inferSelect;
export type LedgerKind = (typeof FIAT_LEDGER_KINDS)[number];

/** Whose account a credit goes to. */
export type AccountOwner =
  | { kind: "borrower"; borrowerId: string }
  | { kind: "koperasi"; koperasiId: string };

export interface Credit {
  owner: AccountOwner;
  kind: LedgerKind;
  /** Rupiah, positive. */
  amount: number;
  /** The confirmed relayer job whose receipt justifies the credit. */
  relayerJobId: string;
  /** A repeated key returns the row it first made and changes nothing. */
  idempotencyKey: string;
}

/**
 * The account of `owner`, created on first use. Credits to one account are
 * serialized until the end of `tx` (the application role may not lock the row
 * itself: it has no UPDATE on accounts), so two credits never read the same
 * balance.
 */
async function lockedAccount(
  tx: Db,
  owner: AccountOwner,
): Promise<typeof fiatAccounts.$inferSelect> {
  const [ownerColumn, ownerId] =
    owner.kind === "borrower"
      ? ([fiatAccounts.borrowerId, owner.borrowerId] as const)
      : ([fiatAccounts.koperasiId, owner.koperasiId] as const);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`fiat:${owner.kind}:${ownerId}`}))`,
  );
  // Raw, because the application role may insert only the owner columns: a
  // query builder names every column (the balance as DEFAULT), which Postgres
  // refuses without the privilege on all of them.
  await tx.execute(
    owner.kind === "borrower"
      ? sql`insert into fiat_accounts (owner_kind, borrower_id) values ('borrower', ${owner.borrowerId}) on conflict do nothing`
      : sql`insert into fiat_accounts (owner_kind, koperasi_id) values ('koperasi', ${owner.koperasiId}) on conflict do nothing`,
  );
  const [account] = await tx
    .select()
    .from(fiatAccounts)
    .where(
      and(eq(fiatAccounts.ownerKind, owner.kind), eq(ownerColumn, ownerId)),
    );
  if (!account) throw new Error("fiat account vanished after its insert");
  return account;
}

/**
 * Appends a ledger row, in the caller's transaction. The only way a balance
 * changes, and the balance moves with the row: a trigger applies it and
 * checks that `balanceAfter` is the old balance plus the amount. Callers (the
 * `FiatBridge`) have already checked the chain. Doing the same credit twice
 * (same `idempotencyKey`) returns the first row and moves nothing; the same
 * key for a different account, amount or job is a bug and throws.
 */
export async function creditAccount(
  tx: Db,
  credit: Credit,
): Promise<LedgerRow> {
  if (!Number.isSafeInteger(credit.amount) || credit.amount <= 0) {
    throw new RangeError("a credit is a positive whole rupiah amount");
  }
  const account = await lockedAccount(tx, credit.owner);
  const [existing] = await tx
    .select()
    .from(fiatLedger)
    .where(eq(fiatLedger.idempotencyKey, credit.idempotencyKey));
  if (existing) {
    if (
      existing.accountId !== account.id ||
      existing.amount !== credit.amount ||
      existing.relayerJobId !== credit.relayerJobId
    ) {
      throw new Error("a ledger key was used for another credit");
    }
    return existing;
  }
  const [row] = await tx
    .insert(fiatLedger)
    .values({
      accountId: account.id,
      kind: credit.kind,
      amount: credit.amount,
      balanceAfter: account.balance + credit.amount,
      relayerJobId: credit.relayerJobId,
      idempotencyKey: credit.idempotencyKey,
    })
    .returning();
  if (!row) throw new Error("ledger insert returned no row");
  return row;
}

/**
 * Throws unless every account's balance is the sum of its ledger and the
 * `balance_after` of its latest row (an account with no rows has balance 0).
 * Reconciliation (M7) will start from the same check.
 */
export async function assertLedgerConsistent(db: Db): Promise<void> {
  const result = await db.execute(sql`
    select a.id,
           a.balance::text as balance,
           coalesce(sum(l.amount), 0)::text as total,
           coalesce(
             (array_agg(l.balance_after order by l.seq desc))[1],
             0
           )::text as latest
    from fiat_accounts a
    left join fiat_ledger l on l.account_id = a.id
    group by a.id, a.balance
  `);
  const bad = rowsOf<{
    id: string;
    balance: string;
    total: string;
    latest: string;
  }>(result).filter(
    (row) => row.balance !== row.total || row.balance !== row.latest,
  );
  if (bad.length > 0) {
    throw new Error(
      `fiat ledger is inconsistent for accounts ${bad.map((row) => row.id).join(", ")}`,
    );
  }
}
