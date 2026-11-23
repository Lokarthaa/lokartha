ALTER TABLE "repayments" DROP CONSTRAINT "repayments_status_check";--> statement-breakpoint
ALTER TABLE "repayments" ALTER COLUMN "status" SET DEFAULT 'minting';--> statement-breakpoint
ALTER TABLE "repayments" ADD CONSTRAINT "repayments_status_check" CHECK ("status" in ('minting', 'settled', 'rejected'));
--> statement-breakpoint
-- The kinds whose cash comes from outside the ledger (a deposit, a QRIS split)
-- are single credits to a koperasi's escrow. The zero-sum check exempts only
-- those, so the database refuses them anywhere else, and as a debit.
CREATE FUNCTION fiat_ledger_exempt_kinds() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  account_kind text;
BEGIN
  IF NEW.kind IN ('koperasi_deposit', 'repayment_qris') THEN
    SELECT owner_kind INTO account_kind FROM public.fiat_accounts WHERE id = NEW.account_id;
    IF account_kind IS DISTINCT FROM 'koperasi_escrow' OR NEW.amount <= 0 THEN
      RAISE EXCEPTION 'an entry of kind % must credit a koperasi escrow account', NEW.kind
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER fiat_ledger_exempt_kinds BEFORE INSERT ON fiat_ledger
  FOR EACH ROW EXECUTE FUNCTION fiat_ledger_exempt_kinds();
