CREATE TABLE "direct_wallet_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"lender_user_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_wallet_reservations_amount_check" CHECK ("amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD COLUMN "chain_job_key" text;--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "direct_wallet_reservations" ADD CONSTRAINT "direct_wallet_reservations_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_wallet_reservations" ADD CONSTRAINT "direct_wallet_reservations_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_wallet_reservations_loan_idx" ON "direct_wallet_reservations" USING btree ("loan_id");--> statement-breakpoint
-- The API holds, uses up and lets lapse reservations; it never deletes them.
GRANT SELECT, INSERT, UPDATE ON "direct_wallet_reservations" TO lokartha_app;
