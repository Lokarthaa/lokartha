-- Stored totals that a ledger already holds are dropped; the app sums the ledger instead.
-- staff_members is an orphan table: no code uses it.
DROP TABLE IF EXISTS "staff_members";--> statement-breakpoint
ALTER TABLE "loans" DROP COLUMN "senior_paid";--> statement-breakpoint
ALTER TABLE "loans" DROP COLUMN "junior_paid";--> statement-breakpoint
ALTER TABLE "neobank_accounts" DROP COLUMN "balance";--> statement-breakpoint
ALTER TABLE "senior_positions" DROP COLUMN "deposited";--> statement-breakpoint
ALTER TABLE "senior_positions" DROP COLUMN "withdrawn";--> statement-breakpoint
ALTER TABLE "sft_tokens" DROP COLUMN "value";--> statement-breakpoint
ALTER TABLE "sft_tokens" DROP COLUMN "allocations";--> statement-breakpoint
-- Payments are recorded once, in loan_payments.
ALTER TABLE "loan_events" DROP CONSTRAINT "loan_events_kind_check";--> statement-breakpoint
ALTER TABLE "loan_events" ADD CONSTRAINT "loan_events_kind_check" CHECK ("kind" in ('decided', 'funded', 'disbursed', 'reminder', 'field_visit', 'reschedule', 'recondition', 'restructure', 'default', 'repaid', 'payout_failed'));--> statement-breakpoint
-- A loan's koperasi, borrower and segment must equal its application's.
ALTER TABLE "applications" ADD CONSTRAINT "applications_loan_key" UNIQUE("id","koperasi_id","borrower_id","segment");--> statement-breakpoint
ALTER TABLE "loans" DROP CONSTRAINT "loans_application_id_applications_id_fk";--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_application_fk" FOREIGN KEY ("application_id","koperasi_id","borrower_id","segment") REFERENCES "public"."applications"("id","koperasi_id","borrower_id","segment") ON DELETE no action ON UPDATE no action;
