ALTER TABLE "direct_loans" ADD COLUMN "chain_loan_id" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_book" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_error" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_attestation_id" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_salt_enc" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_chain_status_check" CHECK ("chain_status" in ('none', 'opening', 'open', 'active', 'repaid', 'cancelled', 'defaulted', 'skipped'));