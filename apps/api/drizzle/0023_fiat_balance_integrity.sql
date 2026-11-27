ALTER TABLE "fiat_deposits" DROP CONSTRAINT "fiat_deposits_status_check";--> statement-breakpoint
ALTER TABLE "fiat_deposits" ADD CONSTRAINT "fiat_deposits_status_check" CHECK ("status" in ('pending', 'settled', 'rejected'));--> statement-breakpoint
-- A balance is only ever the sum of its ledger: it moves by a trigger, in the
-- statement that appends the ledger row, which also checks that the row's
-- balance_after is the old balance plus its amount. The application role can
-- no longer update an account at all. (SECURITY DEFINER: the function runs as
-- the owner of the tables.)
REVOKE UPDATE (balance) ON fiat_accounts FROM lokartha_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION fiat_ledger_apply() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  current_balance bigint;
BEGIN
  SELECT balance INTO current_balance FROM fiat_accounts WHERE id = NEW.account_id FOR UPDATE;
  IF current_balance IS NULL OR NEW.balance_after <> current_balance + NEW.amount THEN
    RAISE EXCEPTION 'fiat_ledger balance_after does not follow the account balance'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE fiat_accounts SET balance = NEW.balance_after WHERE id = NEW.account_id;
  RETURN NULL;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS fiat_ledger_apply ON fiat_ledger;--> statement-breakpoint
CREATE TRIGGER fiat_ledger_apply
  AFTER INSERT ON fiat_ledger
  FOR EACH ROW EXECUTE FUNCTION fiat_ledger_apply();--> statement-breakpoint
-- TRUNCATE fires no row triggers: refuse it on the ledger as well.
DROP TRIGGER IF EXISTS fiat_ledger_no_truncate ON fiat_ledger;--> statement-breakpoint
CREATE TRIGGER fiat_ledger_no_truncate
  BEFORE TRUNCATE ON fiat_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION fiat_ledger_reject_mutation();
