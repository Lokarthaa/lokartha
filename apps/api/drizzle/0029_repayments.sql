CREATE TABLE "repayments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"source" text NOT NULL,
	"amount" bigint NOT NULL,
	"payment_ref" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"relayer_job_id" uuid,
	"sim_day" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repayments_payment_ref_unique" UNIQUE("payment_ref"),
	CONSTRAINT "repayments_source_check" CHECK ("source" in ('va_manual', 'qris_split')),
	CONSTRAINT "repayments_status_check" CHECK ("status" in ('pending', 'minting', 'settled', 'rejected')),
	CONSTRAINT "repayments_amount_check" CHECK ("repayments"."amount" > 0),
	CONSTRAINT "repayments_sim_day_check" CHECK (("repayments"."source" = 'qris_split') = ("repayments"."sim_day" is not null))
);
--> statement-breakpoint
ALTER TABLE "applications" DROP CONSTRAINT "applications_status_check";--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "koperasi" ADD COLUMN "qris_split_bps" integer DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE "repayments" ADD CONSTRAINT "repayments_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repayments" ADD CONSTRAINT "repayments_relayer_job_id_relayer_jobs_id_fk" FOREIGN KEY ("relayer_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "repayments_qris_day_key" ON "repayments" USING btree ("application_id","source","sim_day") WHERE "repayments"."source" = 'qris_split';--> statement-breakpoint
CREATE INDEX "repayments_application_idx" ON "repayments" USING btree ("application_id","status");--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_status_check" CHECK ("status" in ('draft', 'submitted', 'under_review', 'approved', 'rejected', 'cancelled', 'active', 'repaid', 'restructured', 'defaulted', 'written_off'));--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'disbursement_escrow', 'koperasi_deposit', 'repayment_va', 'repayment_qris'));--> statement-breakpoint
ALTER TABLE "koperasi" ADD CONSTRAINT "koperasi_qris_split_bps_check" CHECK ("koperasi"."qris_split_bps" between 0 and 10000);--> statement-breakpoint
-- The API login records a payment and moves it along; lokartha_ics gets nothing.
GRANT SELECT, INSERT ON repayments TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, relayer_job_id) ON repayments TO lokartha_app;
