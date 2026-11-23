ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_job_check";--> statement-breakpoint
DROP INDEX "repayments_qris_day_key";--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD COLUMN "repayment_id" uuid;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_repayment_id_repayments_id_fk" FOREIGN KEY ("repayment_id") REFERENCES "public"."repayments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "repayments_qris_day_key" ON "repayments" USING btree ("application_id","source","sim_day") WHERE "repayments"."source" = 'qris_split' and "repayments"."status" <> 'rejected';--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_repayment_id_unique" UNIQUE("repayment_id");--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_refund_check" CHECK (("fiat_ledger"."kind" = 'sales_refund') = ("fiat_ledger"."repayment_id" is not null));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'disbursement_escrow', 'koperasi_deposit', 'repayment_va', 'repayment_qris', 'sales_income', 'sales_refund'));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_job_check" CHECK (("fiat_ledger"."kind" in ('sales_income', 'sales_refund')) = ("fiat_ledger"."relayer_job_id" is null));--> statement-breakpoint
ALTER TABLE "qris_sales" ADD CONSTRAINT "qris_sales_gross_check" CHECK ("qris_sales"."gross" between 0 and 100000000);
--> statement-breakpoint
-- A split the chain rejected is given back to the borrower (`sales_refund`), a
-- single credit like the rest of the day's sales.
CREATE OR REPLACE FUNCTION fiat_ledger_exempt_owner(kind text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog
AS $$
  SELECT CASE kind
    WHEN 'koperasi_deposit' THEN 'koperasi_escrow'
    WHEN 'repayment_qris' THEN 'koperasi_escrow'
    WHEN 'sales_income' THEN 'borrower'
    WHEN 'sales_refund' THEN 'borrower'
  END
$$;--> statement-breakpoint
-- `sales_refund` cites a rejected QRIS split and must give back what no live
-- split of that loan and day took over, to the borrower of that loan.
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
    SELECT r.amount - COALESCE((
             SELECT sum(l.amount) FROM public.repayments l
              WHERE l.application_id = r.application_id AND l.source = 'qris_split'
                AND l.sim_day = r.sim_day AND l.status <> 'rejected' AND l.id <> r.id
           ), 0),
           a.borrower_id
      INTO refund_due, split_borrower
      FROM public.repayments r JOIN public.applications a ON a.id = r.application_id
      WHERE r.id = NEW.repayment_id AND r.source = 'qris_split' AND r.status = 'rejected';
    SELECT borrower_id INTO account_borrower FROM public.fiat_accounts WHERE id = NEW.account_id;
    IF refund_due IS NULL OR NEW.amount <> refund_due
       OR account_borrower IS DISTINCT FROM split_borrower THEN
      RAISE EXCEPTION 'a sales_refund entry must give the borrower back the rejected split it cites, less what a live split took over'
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
