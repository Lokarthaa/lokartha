-- The kinds whose cash comes from outside the ledger are single credits, and
-- each is credited to one kind of account. That mapping lives here, once: the
-- trigger below refuses an entry on any other account, and the consistency
-- check reads the same function to know which single legs may stand unbalanced.
-- NULL means the kind is not exempt (its legs must sum to zero).
CREATE FUNCTION fiat_ledger_exempt_owner(kind text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog
AS $$
  SELECT CASE kind
    WHEN 'koperasi_deposit' THEN 'koperasi_escrow'
    WHEN 'repayment_qris' THEN 'koperasi_escrow'
  END
$$;--> statement-breakpoint
-- Functions are not executable by PUBLIC here, and the consistency check runs as the application.
GRANT EXECUTE ON FUNCTION fiat_ledger_exempt_owner(text) TO lokartha_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION fiat_ledger_exempt_kinds() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  expected_owner text;
  account_kind text;
BEGIN
  expected_owner := public.fiat_ledger_exempt_owner(NEW.kind);
  IF expected_owner IS NOT NULL THEN
    SELECT owner_kind INTO account_kind FROM public.fiat_accounts WHERE id = NEW.account_id;
    IF account_kind IS DISTINCT FROM expected_owner OR NEW.amount <= 0 THEN
      RAISE EXCEPTION 'an entry of kind % must credit a % account', NEW.kind, expected_owner
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
