ALTER TABLE "fiat_accounts" DROP CONSTRAINT "fiat_accounts_koperasi_id_unique";--> statement-breakpoint
ALTER TABLE "fiat_accounts" DROP CONSTRAINT "fiat_accounts_owner_check";--> statement-breakpoint
ALTER TABLE "fiat_accounts" DROP CONSTRAINT "fiat_accounts_one_owner_check";--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_amount_check";--> statement-breakpoint
ALTER TABLE "fiat_accounts" ADD CONSTRAINT "fiat_accounts_owner_koperasi_unique" UNIQUE("owner_kind","koperasi_id");--> statement-breakpoint
ALTER TABLE "fiat_accounts" ADD CONSTRAINT "fiat_accounts_owner_check" CHECK ("owner_kind" in ('borrower', 'koperasi', 'koperasi_escrow'));--> statement-breakpoint
ALTER TABLE "fiat_accounts" ADD CONSTRAINT "fiat_accounts_one_owner_check" CHECK (("fiat_accounts"."owner_kind" = 'borrower' and "fiat_accounts"."borrower_id" is not null and "fiat_accounts"."koperasi_id" is null) or ("fiat_accounts"."owner_kind" in ('koperasi', 'koperasi_escrow') and "fiat_accounts"."koperasi_id" is not null and "fiat_accounts"."borrower_id" is null));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'disbursement_escrow', 'koperasi_deposit'));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_amount_check" CHECK ("fiat_ledger"."amount" <> 0);--> statement-breakpoint
-- An entry is signed (a debit is negative) and an account never goes below
-- zero: the trigger that applies an entry refuses one that would.
CREATE OR REPLACE FUNCTION fiat_ledger_apply() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_balance bigint;
BEGIN
  SELECT balance INTO current_balance FROM public.fiat_accounts WHERE id = NEW.account_id FOR UPDATE;
  IF current_balance IS NULL OR NEW.balance_after <> current_balance + NEW.amount THEN
    RAISE EXCEPTION 'fiat_ledger balance_after does not follow the account balance'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.balance_after < 0 THEN
    RAISE EXCEPTION 'a fiat account balance cannot go below zero'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.fiat_accounts SET balance = NEW.balance_after WHERE id = NEW.account_id;
  RETURN NULL;
END
$$;
