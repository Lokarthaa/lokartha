import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { rowsOf } from "../db/rows";
import { type FIAT_LEDGER_KINDS, fiatAccounts, fiatLedger } from "../db/schema";

export type LedgerRow = typeof fiatLedger.$inferSelect;
export type LedgerKind = (typeof FIAT_LEDGER_KINDS)[number];

/**
 * Whose account an entry is posted to. The koperasi's escrow is the account
 * the pool's tokens mirror (see `MockFiatBridge`): it is credited by a deposit
 * and debited by a disbursement.
 */
export type AccountOwner =
  | { kind: "borrower"; borrowerId: string }
  | { kind: "koperasi"; koperasiId: string }
  | { kind: "koperasi_escrow"; koperasiId: string };

/**
 * What justifies an entry: the confirmed relayer job whose receipt carries
 * its event, or, for the kinds whose money the chain never sees, the record
 * of where it came from: the day's sales a `sales_income` credits, or the
 * rejected split a `sales_refund` gives back.
 */
export type Citation =
  | {
      relayerJobId: string;
      qrisSalesId?: undefined;
      repaymentId?: undefined;
    }
  | {
      qrisSalesId: string;
      relayerJobId?: undefined;
      repaymentId?: undefined;
    }
  | {
      repaymentId: string;
      relayerJobId?: undefined;
      qrisSalesId?: undefined;
    };

export type Entry = Citation & {
  owner: AccountOwner;
  kind: LedgerKind;
  /** Rupiah, whole and not zero: positive credits the account, negative debits it. */
  amount: number;
  /** A repeated key returns the row it first made and changes nothing. */
  idempotencyKey: string;
};

/**
 * The account of `owner`, created on first use. Entries to one account are
 * serialized until the end of `tx` (the application role may not lock the row
 * itself: it has no UPDATE on accounts), so two entries never read the same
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
      : sql`insert into fiat_accounts (owner_kind, koperasi_id) values (${owner.kind}, ${owner.koperasiId}) on conflict do nothing`,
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
 * `FiatBridge`) have already checked the chain. A debit that would take the
 * balance below zero is refused. Posting the same entry twice (same
 * `idempotencyKey`) returns the first row and moves nothing; the same key for
 * a different account, amount or citation is a bug and throws.
 */
export async function postEntry(tx: Db, entry: Entry): Promise<LedgerRow> {
  if (!Number.isSafeInteger(entry.amount) || entry.amount === 0) {
    throw new RangeError("an entry is a non-zero whole rupiah amount");
  }
  const account = await lockedAccount(tx, entry.owner);
  const [existing] = await tx
    .select()
    .from(fiatLedger)
    .where(eq(fiatLedger.idempotencyKey, entry.idempotencyKey));
  if (existing) {
    if (
      existing.accountId !== account.id ||
      existing.amount !== entry.amount ||
      existing.relayerJobId !== (entry.relayerJobId ?? null) ||
      existing.qrisSalesId !== (entry.qrisSalesId ?? null) ||
      existing.repaymentId !== (entry.repaymentId ?? null)
    ) {
      throw new Error("a ledger key was used for another entry");
    }
    return existing;
  }
  if (account.balance + entry.amount < 0) {
    throw new Error("a fiat account balance cannot go below zero");
  }
  const [row] = await tx
    .insert(fiatLedger)
    .values({
      accountId: account.id,
      kind: entry.kind,
      amount: entry.amount,
      balanceAfter: account.balance + entry.amount,
      relayerJobId: entry.relayerJobId ?? null,
      qrisSalesId: entry.qrisSalesId ?? null,
      repaymentId: entry.repaymentId ?? null,
      idempotencyKey: entry.idempotencyKey,
    })
    .returning();
  if (!row) throw new Error("ledger insert returned no row");
  return row;
}

/**
 * Throws unless every account's balance is the sum of its ledger and the
 * `balance_after` of its latest row (an account with no rows has balance 0),
 * and the legs of every relayer job sum to zero. The exceptions are the kinds
 * whose cash comes from outside (the bank, the shop's sales), which the ledger
 * does not hold an account for (their own rows record the receipt): a deposit
 * (`koperasi_deposit`) and a QRIS split (`repayment_qris`), each a single credit
 * to the escrow, and the rest of the day's sales (`sales_income`) and a
 * rejected split given back (`sales_refund`), each a single credit to the
 * borrower. Which account a kind may credit is
 * `fiat_ledger_exempt_owner`; on any other account the kind is not exempt, and
 * the database refuses it there.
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
  // Only a single credit to the account its kind belongs to may stand without
  // a balancing leg (`fiat_ledger_exempt_owner` maps the kinds; see above).
  const unbalanced = rowsOf<{ job: string }>(
    await db.execute(sql`
      select l.relayer_job_id::text as job
      from fiat_ledger l
      join fiat_accounts a on a.id = l.account_id
      where a.owner_kind is distinct from fiat_ledger_exempt_owner(l.kind)
      group by l.relayer_job_id
      having sum(l.amount) <> 0
    `),
  );
  if (unbalanced.length > 0) {
    throw new Error(
      `fiat ledger legs do not sum to zero for jobs ${unbalanced.map((row) => row.job).join(", ")}`,
    );
  }
}
