CREATE TABLE "fiat_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_kind" text NOT NULL,
	"borrower_id" uuid,
	"koperasi_id" uuid,
	"balance" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiat_accounts_borrower_id_unique" UNIQUE("borrower_id"),
	CONSTRAINT "fiat_accounts_koperasi_id_unique" UNIQUE("koperasi_id"),
	CONSTRAINT "fiat_accounts_owner_check" CHECK ("owner_kind" in ('borrower', 'koperasi')),
	CONSTRAINT "fiat_accounts_balance_check" CHECK ("fiat_accounts"."balance" >= 0),
	CONSTRAINT "fiat_accounts_one_owner_check" CHECK (("fiat_accounts"."owner_kind" = 'borrower' and "fiat_accounts"."borrower_id" is not null and "fiat_accounts"."koperasi_id" is null) or ("fiat_accounts"."owner_kind" = 'koperasi' and "fiat_accounts"."koperasi_id" is not null and "fiat_accounts"."borrower_id" is null))
);
--> statement-breakpoint
CREATE TABLE "fiat_deposits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"ref" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"recorded_by" uuid NOT NULL,
	"settle_job_id" uuid,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiat_deposits_ref_unique" UNIQUE("ref"),
	CONSTRAINT "fiat_deposits_status_check" CHECK ("status" in ('pending', 'settled')),
	CONSTRAINT "fiat_deposits_amount_check" CHECK ("fiat_deposits"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "fiat_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"balance_after" bigint NOT NULL,
	"relayer_job_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiat_ledger_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'koperasi_deposit')),
	CONSTRAINT "fiat_ledger_amount_check" CHECK ("fiat_ledger"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "loan_terms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"principal" integer NOT NULL,
	"term_weeks" integer NOT NULL,
	"weekly_installment" integer NOT NULL,
	"total_due" integer NOT NULL,
	"schedule" jsonb NOT NULL,
	"asked_for_other_fees" boolean NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	"terms_commitment_id" uuid NOT NULL,
	"off_ramp_ref" text NOT NULL,
	"off_ramp_salt_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loan_terms_application_id_unique" UNIQUE("application_id")
);
--> statement-breakpoint
ALTER TABLE "fiat_accounts" ADD CONSTRAINT "fiat_accounts_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_accounts" ADD CONSTRAINT "fiat_accounts_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_deposits" ADD CONSTRAINT "fiat_deposits_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_deposits" ADD CONSTRAINT "fiat_deposits_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_deposits" ADD CONSTRAINT "fiat_deposits_settle_job_id_relayer_jobs_id_fk" FOREIGN KEY ("settle_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_account_id_fiat_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."fiat_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_relayer_job_id_relayer_jobs_id_fk" FOREIGN KEY ("relayer_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_terms" ADD CONSTRAINT "loan_terms_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_terms" ADD CONSTRAINT "loan_terms_terms_commitment_id_chain_commitments_id_fk" FOREIGN KEY ("terms_commitment_id") REFERENCES "public"."chain_commitments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fiat_ledger_account_idx" ON "fiat_ledger" USING btree ("account_id","created_at");--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing on any of these tables.
-- Terms are written once. A balance only changes (never anything else of an
-- account), together with the ledger row that explains it. The ledger is
-- append-only: no UPDATE or DELETE grant, and a trigger that rejects both even
-- for an owner. A deposit only moves from pending to settled.
GRANT SELECT, INSERT ON loan_terms TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON fiat_accounts TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (balance) ON fiat_accounts TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON fiat_ledger TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON fiat_deposits TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, settle_job_id, settled_at) ON fiat_deposits TO lokartha_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION fiat_ledger_reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fiat_ledger is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS fiat_ledger_append_only ON fiat_ledger;--> statement-breakpoint
CREATE TRIGGER fiat_ledger_append_only
  BEFORE UPDATE OR DELETE ON fiat_ledger
  FOR EACH ROW EXECUTE FUNCTION fiat_ledger_reject_mutation();
