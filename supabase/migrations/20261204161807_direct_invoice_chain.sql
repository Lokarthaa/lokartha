CREATE TABLE "direct_book_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"token_id" text NOT NULL,
	"holder" text NOT NULL,
	"lender_user_id" uuid,
	"units" text NOT NULL,
	"tx_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_book_tokens_token_id_unique" UNIQUE("token_id"),
	CONSTRAINT "direct_book_tokens_holder_check" CHECK ("holder" in ('custody', 'wallet')),
	CONSTRAINT "direct_book_tokens_wallet_lender_check" CHECK ("holder" = 'custody' OR "lender_user_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "direct_book_entries" ADD COLUMN "token_id" text;--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD COLUMN "token_id" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_total_due" text;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "chain_token" text;--> statement-breakpoint
ALTER TABLE "direct_book_tokens" ADD CONSTRAINT "direct_book_tokens_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_book_tokens" ADD CONSTRAINT "direct_book_tokens_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_book_tokens_loan_idx" ON "direct_book_tokens" USING btree ("loan_id");--> statement-breakpoint
-- Tokens are recorded from receipts and never changed or deleted.
GRANT SELECT, INSERT ON "direct_book_tokens" TO lokartha_app;
