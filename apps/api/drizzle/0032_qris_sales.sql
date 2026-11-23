CREATE TABLE "qris_sales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"sim_day" date NOT NULL,
	"gross" integer NOT NULL,
	"split" integer NOT NULL,
	"income" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qris_sales_application_day_key" UNIQUE("application_id","sim_day"),
	CONSTRAINT "qris_sales_amounts_check" CHECK ("qris_sales"."split" >= 0 and "qris_sales"."income" >= 0 and "qris_sales"."gross" = "qris_sales"."split" + "qris_sales"."income")
);
--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "fiat_ledger" ALTER COLUMN "relayer_job_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD COLUMN "qris_sales_id" uuid;--> statement-breakpoint
ALTER TABLE "qris_sales" ADD CONSTRAINT "qris_sales_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_qris_sales_id_qris_sales_id_fk" FOREIGN KEY ("qris_sales_id") REFERENCES "public"."qris_sales"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_qris_sales_id_unique" UNIQUE("qris_sales_id");--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_job_check" CHECK (("fiat_ledger"."kind" = 'sales_income') = ("fiat_ledger"."relayer_job_id" is null));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_sales_check" CHECK (("fiat_ledger"."kind" = 'sales_income') = ("fiat_ledger"."qris_sales_id" is not null));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'disbursement_escrow', 'koperasi_deposit', 'repayment_va', 'repayment_qris', 'sales_income'));--> statement-breakpoint
-- The API login records a day's sales and nothing more; lokartha_ics gets nothing.
GRANT SELECT, INSERT ON qris_sales TO lokartha_app;--> statement-breakpoint
-- A borrower's share of a day's sales is the one single credit whose account is a borrower's.
CREATE OR REPLACE FUNCTION fiat_ledger_exempt_owner(kind text) RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog
AS $$
  SELECT CASE kind
    WHEN 'koperasi_deposit' THEN 'koperasi_escrow'
    WHEN 'repayment_qris' THEN 'koperasi_escrow'
    WHEN 'sales_income' THEN 'borrower'
  END
$$;--> statement-breakpoint
-- An entry cites a confirmed relayer job, except `sales_income`, whose cash did
-- not pass through the chain: it cites the day's sales, and must be the income
-- of those sales, credited to the borrower of that loan.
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
