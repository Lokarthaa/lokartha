CREATE TABLE "direct_book_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"lender_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	"units" text,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_book_entries_tx_hash_unique" UNIQUE("tx_hash"),
	CONSTRAINT "direct_book_entries_kind_check" CHECK ("kind" in ('owed', 'claimed', 'refunded')),
	CONSTRAINT "direct_book_entries_amount_check" CHECK ("amount" >= 0),
	CONSTRAINT "direct_book_entries_tx_check" CHECK ("kind" = 'owed' OR "tx_hash" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD COLUMN "source" text DEFAULT 'saldo' NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD COLUMN "tx_hash" text;--> statement-breakpoint
ALTER TABLE "direct_book_entries" ADD CONSTRAINT "direct_book_entries_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_book_entries" ADD CONSTRAINT "direct_book_entries_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_book_entries_loan_idx" ON "direct_book_entries" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "direct_book_entries_lender_idx" ON "direct_book_entries" USING btree ("lender_user_id");--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD CONSTRAINT "direct_contributions_tx_hash_unique" UNIQUE("tx_hash");--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD CONSTRAINT "direct_contributions_source_check" CHECK ("source" in ('saldo', 'wallet'));--> statement-breakpoint
ALTER TABLE "direct_contributions" ADD CONSTRAINT "direct_contributions_wallet_tx_check" CHECK ("source" = 'saldo' OR "tx_hash" IS NOT NULL);--> statement-breakpoint
-- The API inserts and reads these; it never updates or deletes them (append only).
GRANT SELECT, INSERT ON "direct_book_entries" TO lokartha_app;
