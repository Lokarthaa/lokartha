ALTER TABLE "direct_loans" DROP CONSTRAINT "direct_loans_status_check";--> statement-breakpoint
DROP INDEX "direct_loans_one_unfinished";--> statement-breakpoint
ALTER TABLE "direct_loans" ALTER COLUMN "status" SET DEFAULT 'verifying';--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "application_ref" text DEFAULT replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "applicant_ref" text DEFAULT replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "monthly_income" bigint;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "income_claim_id" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "direct_loans_one_unfinished" ON "direct_loans" USING btree ("borrower_user_id") WHERE "status" in ('verifying', 'open', 'active');--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_application_ref_unique" UNIQUE("application_ref");--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_income_claim_id_unique" UNIQUE("income_claim_id");--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_status_check" CHECK ("status" in ('verifying', 'open', 'active', 'repaid', 'cancelled'));