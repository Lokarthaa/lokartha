ALTER TABLE "decisions" ADD COLUMN "reason_enc" text;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD COLUMN "reason_enc" text;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_job_account_key" UNIQUE("relayer_job_id","account_id");--> statement-breakpoint
-- An entry may cite only a job the chain confirmed (its status is read inside
-- the trigger, which runs with the owner's rights and a fixed search path).
CREATE OR REPLACE FUNCTION fiat_ledger_apply() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_balance bigint;
  job_status text;
BEGIN
  SELECT status INTO job_status FROM public.relayer_jobs WHERE id = NEW.relayer_job_id;
  IF job_status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'a fiat ledger entry must cite a confirmed relayer job'
      USING ERRCODE = 'check_violation';
  END IF;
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
$$;--> statement-breakpoint
-- Rows that must never change after they are written, or only in the columns
-- that record their use: commitments are insert-only, a challenge or a
-- prepared approval is only ever marked used.
REVOKE UPDATE ON koperasi_commitments FROM lokartha_app;--> statement-breakpoint
REVOKE UPDATE ON wallet_challenges FROM lokartha_app;--> statement-breakpoint
GRANT UPDATE (used_at) ON wallet_challenges TO lokartha_app;--> statement-breakpoint
REVOKE UPDATE ON prepared_approvals FROM lokartha_app;--> statement-breakpoint
GRANT UPDATE (used_at) ON prepared_approvals TO lokartha_app;
