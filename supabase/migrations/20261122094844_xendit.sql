CREATE TABLE "payout_accounts" (
	"borrower_id" uuid PRIMARY KEY NOT NULL,
	"bank_code" text NOT NULL,
	"account_holder" text NOT NULL,
	"account_number_enc" text NOT NULL,
	"account_last4" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "xendit_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"loan_id" uuid NOT NULL,
	"reference_id" text NOT NULL,
	"xendit_id" text,
	"amount" bigint NOT NULL,
	"status" text NOT NULL,
	"qr_string" text,
	"failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "xendit_transactions_reference_id_unique" UNIQUE("reference_id"),
	CONSTRAINT "xendit_transactions_kind_check" CHECK ("kind" in ('payout', 'qris'))
);
--> statement-breakpoint
ALTER TABLE "loan_events" DROP CONSTRAINT "loan_events_kind_check";--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xendit_transactions" ADD CONSTRAINT "xendit_transactions_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "xendit_transactions_loan_idx" ON "xendit_transactions" USING btree ("loan_id");--> statement-breakpoint
ALTER TABLE "loan_events" ADD CONSTRAINT "loan_events_kind_check" CHECK ("kind" in ('decided', 'funded', 'disbursed', 'payment', 'reminder', 'field_visit', 'reschedule', 'recondition', 'restructure', 'default', 'repaid', 'payout_failed'));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON payout_accounts, xendit_transactions TO lokartha_app;
