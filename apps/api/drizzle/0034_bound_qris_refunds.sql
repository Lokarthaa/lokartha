-- A `sales_refund` gives back only what the day's split took from the sales and
-- nothing took over: the split booked in `qris_sales`, less the live splits of
-- that loan and day, less what earlier refunds of that day's splits already
-- gave back. It cites a split the chain reverted (its job says so), not one the
-- chain took, whatever the split's own status says.
CREATE OR REPLACE FUNCTION fiat_ledger_apply() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_balance bigint;
  job_status text;
  sale_income integer;
  sale_borrower uuid;
  account_borrower uuid;
  refund_due numeric;
  split_borrower uuid;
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
    SELECT status INTO job_status FROM public.relayer_jobs WHERE id = NEW.relayer_job_id;
    IF job_status IS DISTINCT FROM 'confirmed' THEN
      RAISE EXCEPTION 'a fiat ledger entry must cite a confirmed relayer job'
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
$$;
