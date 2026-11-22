import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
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
 * The account of `owner`, created on first use, locked until the end of `tx`
 * so two credits to it never read the same balance.
 */
async function lockedAccount(
  tx: Db,
  owner: AccountOwner,
): Promise<typeof fiatAccounts.$inferSelect> {
  const [ownerColumn, ownerId] =
    owner.kind === "borrower"
      ? ([fiatAccounts.borrowerId, owner.borrowerId] as const)
      : ([fiatAccounts.koperasiId, owner.koperasiId] as const);
  await tx
    .insert(fiatAccounts)
    .values(
      owner.kind === "borrower"
        ? { ownerKind: "borrower", borrowerId: owner.borrowerId }
        : { ownerKind: "koperasi", koperasiId: owner.koperasiId },
    )
    .onConflictDoNothing();
  const [account] = await tx
    .select()
    .from(fiatAccounts)
    .where(
      and(eq(fiatAccounts.ownerKind, owner.kind), eq(ownerColumn, ownerId)),
    )
    .for("update");
  if (!account) throw new Error("fiat account vanished after its insert");
  return account;
}

/**
 * Appends a ledger row and moves the account's balance with it, in the
 * caller's transaction. The only way a balance changes: callers (the
 * `FiatBridge`) have already checked the chain. Doing the same credit twice
 * (same `idempotencyKey`) returns the first row and moves nothing.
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
  if (existing) return existing;
  const balanceAfter = account.balance + credit.amount;
  await tx
    .update(fiatAccounts)
    .set({ balance: balanceAfter })
    .where(eq(fiatAccounts.id, account.id));
  const [row] = await tx
    .insert(fiatLedger)
    .values({
      accountId: account.id,
      kind: credit.kind,
      amount: credit.amount,
      balanceAfter,
      relayerJobId: credit.relayerJobId,
      idempotencyKey: credit.idempotencyKey,
    })
    .returning();
  if (!row) throw new Error("ledger insert returned no row");
  return row;
}
