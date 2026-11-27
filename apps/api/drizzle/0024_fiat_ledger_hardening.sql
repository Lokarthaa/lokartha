ALTER TABLE "fiat_ledger" ADD COLUMN "seq" bigserial NOT NULL;--> statement-breakpoint
GRANT USAGE ON SEQUENCE fiat_ledger_seq_seq TO lokartha_app;--> statement-breakpoint
-- The balance trigger runs with the owner's rights, so nothing it names may
-- resolve to an object the caller can create: pg_temp comes last, and every
-- relation is schema-qualified.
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
  UPDATE public.fiat_accounts SET balance = NEW.balance_after WHERE id = NEW.account_id;
  RETURN NULL;
END
$$;--> statement-breakpoint
-- An account is born empty: the application may not name the balance at all,
-- and a trigger refuses a non-zero one from anyone else.
REVOKE INSERT ON fiat_accounts FROM lokartha_app;--> statement-breakpoint
GRANT INSERT (id, owner_kind, borrower_id, koperasi_id, created_at) ON fiat_accounts TO lokartha_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION fiat_accounts_start_empty() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.balance <> 0 THEN
    RAISE EXCEPTION 'a fiat account starts with a zero balance'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS fiat_accounts_start_empty ON fiat_accounts;--> statement-breakpoint
CREATE TRIGGER fiat_accounts_start_empty
  BEFORE INSERT ON fiat_accounts
  FOR EACH ROW EXECUTE FUNCTION fiat_accounts_start_empty();
