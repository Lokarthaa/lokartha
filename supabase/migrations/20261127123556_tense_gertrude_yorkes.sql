CREATE TABLE "direct_contributions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"lender_user_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_contributions_amount_check" CHECK ("amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "direct_identities" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"name_enc" text,
	"nik_enc" text,
	"session_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_identities_status_check" CHECK ("status" in ('pending', 'verified', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "wallet_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"loan_id" uuid,
	"transfer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_entries_transfer_kind_key" UNIQUE("transfer_id","kind"),
	CONSTRAINT "wallet_entries_kind_check" CHECK ("kind" in ('topup', 'fund', 'refund', 'disburse', 'repay', 'return', 'withdraw', 'reversal'))
);
--> statement-breakpoint
CREATE TABLE "wallet_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reference_id" text NOT NULL,
	"provider_id" text,
	"qr_string" text,
	"bank" text,
	"account_holder" text,
	"account_last4" text,
	"failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_transfers_reference_id_unique" UNIQUE("reference_id"),
	CONSTRAINT "wallet_transfers_kind_check" CHECK ("kind" in ('topup', 'withdraw')),
	CONSTRAINT "wallet_transfers_status_check" CHECK ("status" in ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "direct_loans" DROP CONSTRAINT "direct_loans_lender_check";--> statement-breakpoint
ALTER TABLE "direct_loans" DROP CONSTRAINT "direct_loans_status_check";--> statement-breakpoint
ALTER TABLE "direct_loans" DROP CONSTRAINT "direct_loans_lender_user_id_users_id_fk";
--> statement-breakpoint
DROP INDEX "direct_loans_lender_idx";--> statement-breakpoint
DROP INDEX "direct_loans_one_unfinished";--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "dscr_bps" integer;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "subscores" jsonb;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "rules_version" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "defaulted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD CONSTRAINT "direct_contributions_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD CONSTRAINT "direct_contributions_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_identities" ADD CONSTRAINT "direct_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_entries" ADD CONSTRAINT "wallet_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_entries" ADD CONSTRAINT "wallet_entries_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_entries" ADD CONSTRAINT "wallet_entries_transfer_id_wallet_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."wallet_transfers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_transfers" ADD CONSTRAINT "wallet_transfers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_contributions_loan_idx" ON "direct_contributions" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "direct_contributions_lender_idx" ON "direct_contributions" USING btree ("lender_user_id");--> statement-breakpoint
CREATE INDEX "wallet_entries_user_idx" ON "wallet_entries" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "wallet_entries_loan_idx" ON "wallet_entries" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "wallet_transfers_user_idx" ON "wallet_transfers" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "direct_loans_one_unfinished" ON "direct_loans" USING btree ("borrower_user_id") WHERE "status" in ('verifying', 'open', 'active', 'defaulted');--> statement-breakpoint
ALTER TABLE "direct_loans" DROP COLUMN "lender_user_id";--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_status_check" CHECK ("status" in ('verifying', 'rejected', 'open', 'active', 'repaid', 'cancelled', 'defaulted'));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "direct_contributions", "direct_identities", "wallet_entries", "wallet_transfers" TO lokartha_app;
