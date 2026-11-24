-- Every entry that is not a single credit from outside the ledger cites a
-- confirmed relayer job, and the job must be the one that kind of entry
-- belongs to: of the right function, for the loan or koperasi whose account the
-- entry moves, and (for a repayment or a withdrawal) for the amount the row
-- that names the job says. An entry of a kind this function does not know is
-- refused, so a new kind cannot go unbound.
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
      -- The burn of a loan's own principal: its borrower's account and its koperasi's escrow.
      SELECT a.borrower_id, a.koperasi_id INTO loan_borrower, loan_koperasi
        FROM public.applications a WHERE a.id = job.application_id;
      bound := job.function_name = 'burnFrom'
        AND loan_borrower IS NOT NULL
        AND CASE NEW.kind
              WHEN 'disbursement'
                THEN account.owner_kind = 'borrower' AND account.borrower_id = loan_borrower
              ELSE account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = loan_koperasi
            END;
    ELSIF NEW.kind = 'koperasi_deposit' THEN
      -- The mint of a deposit of the escrow's own koperasi.
      bound := job.function_name = 'mintToPool'
        AND job.args ->> 2 = '0'
        AND account.owner_kind = 'koperasi_escrow'
        AND EXISTS (
          SELECT 1 FROM public.fiat_deposits d
           WHERE d.settle_job_id = job.id AND d.koperasi_id = account.koperasi_id
        );
    ELSIF NEW.kind IN ('repayment_va', 'repayment_qris') THEN
      -- The mint of a repayment of the source and amount the row that names it says,
      -- on its borrower's account (a manual payment) or its koperasi's escrow.
      bound := job.function_name = 'mintToPool'
        AND job.args ->> 2 = '1'
        AND EXISTS (
          SELECT 1
            FROM public.repayments r
            JOIN public.applications a ON a.id = r.application_id
           WHERE r.relayer_job_id = job.id
             AND r.amount = abs(NEW.amount)
             AND CASE NEW.kind
                   WHEN 'repayment_va'
                     THEN r.source = 'va_manual'
                       AND ((account.owner_kind = 'borrower' AND account.borrower_id = a.borrower_id)
                         OR (account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = a.koperasi_id))
                   ELSE r.source = 'qris_split'
                       AND account.owner_kind = 'koperasi_escrow' AND account.koperasi_id = a.koperasi_id
                 END
        );
    ELSIF NEW.kind IN ('withdrawal', 'withdrawal_escrow') THEN
      -- The burn of a withdrawal of the account's own koperasi, for its amount.
      bound := job.function_name = 'burnFrom'
        AND EXISTS (
          SELECT 1 FROM public.withdrawals w
           WHERE w.burn_job_id = job.id
             AND w.amount = abs(NEW.amount)
             AND w.koperasi_id = account.koperasi_id
             AND account.owner_kind = CASE NEW.kind
                   WHEN 'withdrawal' THEN 'koperasi'
                   ELSE 'koperasi_escrow'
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
-- A day's sales are booked for a simulated day that has come (the day the
-- simulated clock is on, or an earlier one) and for a loan that has been paid
-- out. The clock's day is the system time plus the stored offset, in UTC, as
-- the API reads it; with no clock row the offset is 0.
CREATE FUNCTION qris_sales_guard() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  clock_offset_ms bigint;
  loan_status text;
BEGIN
  SELECT offset_ms INTO clock_offset_ms FROM public.sim_clock WHERE id = 1;
  IF NEW.sim_day > ((pg_catalog.now() + COALESCE(clock_offset_ms, 0) * interval '1 millisecond')
                    AT TIME ZONE 'UTC')::date THEN
    RAISE EXCEPTION 'qris sales cannot be booked for a day after the simulated day'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT status INTO loan_status FROM public.applications WHERE id = NEW.application_id;
  IF loan_status IS NULL OR loan_status NOT IN ('active', 'restructured', 'defaulted', 'written_off', 'repaid') THEN
    RAISE EXCEPTION 'qris sales can be booked only for a loan that has been paid out'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER qris_sales_guard BEFORE INSERT ON qris_sales
  FOR EACH ROW EXECUTE FUNCTION qris_sales_guard();
