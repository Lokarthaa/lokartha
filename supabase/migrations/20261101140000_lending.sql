CREATE TABLE "blacklist" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"loan_id" uuid,
	"reason" text NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_legal" (
	"borrower_id" uuid PRIMARY KEY NOT NULL,
	"nib" text,
	"npwp" text,
	"member_number" text,
	"documents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"off_taker" text NOT NULL,
	"amount" bigint NOT NULL,
	"issue_date" date NOT NULL,
	"due_days" integer NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "koperasi_capital" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"loan_id" uuid,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "koperasi_capital_kind_check" CHECK ("kind" in ('deposit', 'withdraw', 'allocate', 'return', 'cover_loss'))
);
--> statement-breakpoint
CREATE TABLE "loan_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"note" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loan_events_kind_check" CHECK ("kind" in ('decided', 'funded', 'disbursed', 'payment', 'reminder', 'field_visit', 'reschedule', 'recondition', 'restructure', 'default', 'repaid'))
);
--> statement-breakpoint
CREATE TABLE "loan_installments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"due_date" date NOT NULL,
	"principal" bigint NOT NULL,
	"interest" bigint NOT NULL,
	"paid" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'due' NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "loan_installments_loan_seq_key" UNIQUE("loan_id","seq"),
	CONSTRAINT "loan_installments_status_check" CHECK ("status" in ('due', 'paid', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "loan_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"source" text NOT NULL,
	"senior_part" bigint NOT NULL,
	"junior_part" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "loans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"borrower_id" uuid NOT NULL,
	"segment" text NOT NULL,
	"status" text NOT NULL,
	"grade" text NOT NULL,
	"decision_mode" text NOT NULL,
	"decided_by" uuid,
	"decision_note" text,
	"checks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"requested" bigint NOT NULL,
	"credit_line" bigint NOT NULL,
	"principal" bigint NOT NULL,
	"apr_bps" integer NOT NULL,
	"tenor_days" integer NOT NULL,
	"repayment" text NOT NULL,
	"junior_bps" integer NOT NULL,
	"junior_amount" bigint NOT NULL,
	"senior_amount" bigint NOT NULL,
	"senior_rate_bps" integer NOT NULL,
	"senior_owed" bigint NOT NULL,
	"senior_paid" bigint DEFAULT 0 NOT NULL,
	"junior_paid" bigint DEFAULT 0 NOT NULL,
	"disbursed_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loans_application_id_unique" UNIQUE("application_id"),
	CONSTRAINT "loans_status_check" CHECK ("status" in ('under_review', 'awaiting_funding', 'active', 'repaid', 'defaulted', 'rejected')),
	CONSTRAINT "loans_segment_check" CHECK ("segment" in ('micro', 'small'))
);
--> statement-breakpoint
CREATE TABLE "neobank_accounts" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"account_number" text NOT NULL,
	"balance" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "neobank_accounts_account_number_unique" UNIQUE("account_number")
);
--> statement-breakpoint
CREATE TABLE "neobank_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"loan_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "neobank_transactions_kind_check" CHECK ("kind" in ('disbursement', 'qris_sale', 'installment', 'topup'))
);
--> statement-breakpoint
CREATE TABLE "senior_pool_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"cash" bigint NOT NULL,
	"outstanding" bigint DEFAULT 0 NOT NULL,
	"user_id" uuid,
	"loan_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "senior_pool_ledger_kind_check" CHECK ("kind" in ('deposit', 'withdraw', 'fund', 'repay', 'loss', 'loss_covered'))
);
--> statement-breakpoint
CREATE TABLE "senior_positions" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"shares" bigint DEFAULT 0 NOT NULL,
	"deposited" bigint DEFAULT 0 NOT NULL,
	"withdrawn" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sft_tokens" (
	"token_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sft_tokens_token_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"loan_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"slot" text NOT NULL,
	"value" bigint NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"allocations" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sft_tokens_loan_id_unique" UNIQUE("loan_id")
);
--> statement-breakpoint
ALTER TABLE "applications" DROP CONSTRAINT "applications_tenor_weeks_check";--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "segment" text DEFAULT 'micro' NOT NULL;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "tenor_days" integer;--> statement-breakpoint
ALTER TABLE "blacklist" ADD CONSTRAINT "blacklist_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blacklist" ADD CONSTRAINT "blacklist_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_legal" ADD CONSTRAINT "business_legal_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "koperasi_capital" ADD CONSTRAINT "koperasi_capital_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "koperasi_capital" ADD CONSTRAINT "koperasi_capital_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "koperasi_capital" ADD CONSTRAINT "koperasi_capital_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_events" ADD CONSTRAINT "loan_events_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_events" ADD CONSTRAINT "loan_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_installments" ADD CONSTRAINT "loan_installments_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_payments" ADD CONSTRAINT "loan_payments_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "neobank_accounts" ADD CONSTRAINT "neobank_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "neobank_transactions" ADD CONSTRAINT "neobank_transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "neobank_transactions" ADD CONSTRAINT "neobank_transactions_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "senior_pool_ledger" ADD CONSTRAINT "senior_pool_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "senior_pool_ledger" ADD CONSTRAINT "senior_pool_ledger_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "senior_positions" ADD CONSTRAINT "senior_positions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sft_tokens" ADD CONSTRAINT "sft_tokens_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loans_koperasi_idx" ON "loans" USING btree ("koperasi_id","created_at");--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_segment_check" CHECK ("segment" in ('micro', 'small'));--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_days_check" CHECK ("applications"."tenor_days" is null or "applications"."tenor_days" between 14 and 180);--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_weeks_check" CHECK ("applications"."tenor_weeks" between 2 and 26);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON loans, loan_installments, loan_payments, loan_events, koperasi_capital, senior_pool_ledger, senior_positions, sft_tokens, neobank_accounts, neobank_transactions, invoices, business_legal, blacklist TO lokartha_app;
