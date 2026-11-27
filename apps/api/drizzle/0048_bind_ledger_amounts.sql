-- An entry is also bound to the amount and direction its source says: a
-- disbursement moves the loan's principal once (out of the escrow, into the
-- borrower's account), a deposit the amount of its deposit, a repayment the
-- amount of its row (out of the borrower's account for a manual payment, into
-- the escrow), a withdrawal the amount of its row (out of the escrow, to the
-- koperasi). A deposit that was rejected and a repayment that was rejected
-- justify nothing. Every earlier branch is kept.
CREATE OR REPLACE FUNCTION fiat_ledger_apply() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_balance bigint;
  job public.relayer_jobs%ROWTYPE;
  account public.fiat_accounts%ROWTYPE;
  sale_income integer;
  sale_borrower uuid;
  account_borrower uuid;
  refund_due numeric;
  split_borrower uuid;
  loan_borrower uuid;
  loan_koperasi uuid;
  loan_principal integer;
  bound boolean;
BEGIN
  IF NEW.kind = 'sales_income' THEN
    SELECT s.income, a.borrower_id INTO sale_income, sale_borrower
      FROM public.qris_sales s JOIN public.applications a ON a.id = s.application_id
      WHERE s.id = NEW.qris_sales_id;
    SELECT borrower_id INTO account_borrower FROM public.fiat_accounts WHERE id = NEW.account_id;
    IF sale_income IS NULL OR NEW.amount <> sale_income
       OR account_borrower IS DISTINCT FROM sale_borrower THEN
      RAISE EXCEPTION 'a sales_income entry must credit the income of the sales it cites to their borrower'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.kind = 'sales_refund' THEN
    SELECT s.split
             - COALESCE((
                 SELECT sum(l.amount) FROM public.repayments l
                  WHERE l.application_id = r.application_id AND l.source = 'qris_split'
                    AND l.sim_day = r.sim_day AND l.status <> 'rejected' AND l.id <> r.id
               ), 0)
             - COALESCE((
                 SELECT sum(f.amount) FROM public.fiat_ledger f
                   JOIN public.repayments r2 ON r2.id = f.repayment_id
                  WHERE f.kind = 'sales_refund' AND f.id <> NEW.id AND r2.application_id = r.application_id
                    AND r2.sim_day = r.sim_day
               ), 0),
           a.borrower_id
      INTO refund_due, split_borrower
      FROM public.repayments r
      JOIN public.applications a ON a.id = r.application_id
      JOIN public.qris_sales s
        ON s.application_id = r.application_id AND s.sim_day = date '1970-01-01' + r.sim_day
      JOIN public.relayer_jobs j ON j.id = r.relayer_job_id
      WHERE r.id = NEW.repayment_id AND r.source = 'qris_split'
        AND r.status = 'rejected' AND j.status = 'reverted';
    SELECT borrower_id INTO account_borrower FROM public.fiat_accounts WHERE id = NEW.account_id;
    IF refund_due IS NULL OR NEW.amount <> refund_due
       OR account_borrower IS DISTINCT FROM split_borrower THEN
      RAISE EXCEPTION 'a sales_refund entry must give the borrower back what the reverted split it cites took and no live split took over'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT * INTO job FROM public.relayer_jobs WHERE id = NEW.relayer_job_id;
    IF job.status IS DISTINCT FROM 'confirmed' THEN
      RAISE EXCEPTION 'a fiat ledger entry must cite a confirmed relayer job'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO account FROM public.fiat_accounts WHERE id = NEW.account_id;

    IF NEW.kind IN ('disbursement', 'disbursement_escrow') THEN
      -- The burn of a loan's own principal, once: the principal leaves the koperasi's
      -- escrow and reaches the borrower's account.
      SELECT a.borrower_id, a.koperasi_id, t.principal INTO loan_borrower, loan_koperasi, loan_principal
        FROM public.applications a
        JOIN public.loan_terms t ON t.application_id = a.id
       WHERE a.id = job.application_id;
      bound := job.function_name = 'burnFrom'
        AND job.kind = job.function_name
        AND loan_borrower IS NOT NULL
        AND NEW.amount = CASE NEW.kind WHEN 'disbursement' THEN loan_principal ELSE -loan_principal END
        AND CASE NEW.kind
              WHEN 'disbursement'
                THEN account.owner_kind = 'borrower' AND account.borrower_id = loan_borrower
              ELSE account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = loan_koperasi
            END
        AND NOT EXISTS (
          SELECT 1
            FROM public.fiat_ledger f
            JOIN public.relayer_jobs j2 ON j2.id = f.relayer_job_id
           WHERE f.kind = NEW.kind AND f.id <> NEW.id AND j2.application_id = job.application_id
        );
    ELSIF NEW.kind = 'koperasi_deposit' THEN
      -- The mint of a deposit of the escrow's own koperasi, for that deposit's amount.
      bound := job.function_name = 'mintToPool'
        AND job.kind = job.function_name
        AND job.args ->> 2 = '0'
        AND account.owner_kind = 'koperasi_escrow'
        AND EXISTS (
          SELECT 1 FROM public.fiat_deposits d
           WHERE d.settle_job_id = job.id AND d.koperasi_id = account.koperasi_id
             AND d.amount = NEW.amount AND d.status <> 'rejected'
        );
    ELSIF NEW.kind IN ('repayment_va', 'repayment_qris') THEN
      -- The mint of a repayment of the source and amount the row that names it says:
      -- a manual payment leaves its borrower's account and reaches the escrow, a
      -- split reaches the escrow.
      bound := job.function_name = 'mintToPool'
        AND job.kind = job.function_name
        AND job.args ->> 2 = '1'
        AND EXISTS (
          SELECT 1
            FROM public.repayments r
            JOIN public.applications a ON a.id = r.application_id
           WHERE r.relayer_job_id = job.id
             AND r.status <> 'rejected'
             AND CASE NEW.kind
                   WHEN 'repayment_va'
                     THEN r.source = 'va_manual'
                       AND ((account.owner_kind = 'borrower' AND account.borrower_id = a.borrower_id
                             AND NEW.amount = -r.amount)
                         OR (account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = a.koperasi_id
                             AND NEW.amount = r.amount))
                   ELSE r.source = 'qris_split'
                       AND account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = a.koperasi_id
                       AND NEW.amount = r.amount
                 END
        );
    ELSIF NEW.kind IN ('withdrawal', 'withdrawal_escrow') THEN
      -- The burn of a withdrawal of the account's own koperasi: its amount leaves the
      -- escrow and is paid to the koperasi.
      bound := job.function_name = 'burnFrom'
        AND job.kind = job.function_name
        AND EXISTS (
          SELECT 1 FROM public.withdrawals w
           WHERE w.burn_job_id = job.id
             AND w.koperasi_id = account.koperasi_id
             AND CASE NEW.kind
                   WHEN 'withdrawal' THEN account.owner_kind = 'koperasi' AND NEW.amount = w.amount
                   ELSE account.owner_kind = 'koperasi_escrow' AND NEW.amount = -w.amount
                 END
        );
    ELSE
      RAISE EXCEPTION 'a fiat ledger entry of kind % has no job binding', NEW.kind
        USING ERRCODE = 'check_violation';
    END IF;
    IF bound IS NOT TRUE THEN
      RAISE EXCEPTION 'a fiat ledger % entry does not match the relayer job it cites', NEW.kind
        USING ERRCODE = 'check_violation';
    END IF;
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
-- The relayer's jobs are the evidence the ledger binds to: the API login enqueues
-- one (always queued) and moves it through its lifecycle, but never rewrites what
-- the job is (kind, function, arguments, sender, target, loan or koperasi).
REVOKE UPDATE ON relayer_jobs FROM lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, raw_tx, tx_hash, superseded_tx_hashes, nonce, attempts, next_attempt_at, last_error, receipt, updated_at)
  ON relayer_jobs TO lokartha_app;--> statement-breakpoint
CREATE FUNCTION relayer_jobs_new_queued() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'queued' THEN
    RAISE EXCEPTION 'a relayer job starts queued'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER relayer_jobs_new_queued BEFORE INSERT ON relayer_jobs
  FOR EACH ROW EXECUTE FUNCTION relayer_jobs_new_queued();
