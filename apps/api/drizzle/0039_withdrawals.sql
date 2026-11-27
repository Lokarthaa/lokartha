CREATE TABLE "withdrawals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"payout_ref" text NOT NULL,
	"account_ref" text NOT NULL,
	"status" text DEFAULT 'signing' NOT NULL,
	"executable_at" timestamp with time zone,
	"requested_by" uuid NOT NULL,
	"request_job_id" uuid,
	"execute_job_id" uuid,
	"burn_job_id" uuid,
	"cancel_job_id" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "withdrawals_payout_ref_unique" UNIQUE("payout_ref"),
	CONSTRAINT "withdrawals_status_check" CHECK ("status" in ('signing', 'requesting', 'pending', 'executing', 'paying_out', 'paid', 'cancelling', 'cancelled', 'blocked', 'rejected')),
	CONSTRAINT "withdrawals_amount_check" CHECK ("withdrawals"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "fiat_ledger" DROP CONSTRAINT "fiat_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_request_job_id_relayer_jobs_id_fk" FOREIGN KEY ("request_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_execute_job_id_relayer_jobs_id_fk" FOREIGN KEY ("execute_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_burn_job_id_relayer_jobs_id_fk" FOREIGN KEY ("burn_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_cancel_job_id_relayer_jobs_id_fk" FOREIGN KEY ("cancel_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "withdrawals_koperasi_idx" ON "withdrawals" USING btree ("koperasi_id","created_at");--> statement-breakpoint
CREATE INDEX "withdrawals_status_idx" ON "withdrawals" USING btree ("status");--> statement-breakpoint
ALTER TABLE "fiat_ledger" ADD CONSTRAINT "fiat_ledger_kind_check" CHECK ("kind" in ('disbursement', 'disbursement_escrow', 'koperasi_deposit', 'repayment_va', 'repayment_qris', 'sales_income', 'sales_refund', 'withdrawal', 'withdrawal_escrow'));--> statement-breakpoint
-- The API login records a withdrawal and moves it along; lokartha_ics gets nothing. Who asked and how much are never changed.
GRANT SELECT, INSERT ON withdrawals TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, executable_at, request_job_id, execute_job_id, burn_job_id, cancel_job_id, last_error, updated_at) ON withdrawals TO lokartha_app;
