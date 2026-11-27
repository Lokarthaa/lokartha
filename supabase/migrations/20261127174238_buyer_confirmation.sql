ALTER TABLE "direct_invoices" ADD COLUMN "buyer_user_id" uuid;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "listed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "direct_invoices" ADD CONSTRAINT "direct_invoices_buyer_user_id_users_id_fk" FOREIGN KEY ("buyer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Requests already listed before this were listed and accepted when scored.
UPDATE "direct_loans" SET "accepted_at" = "verified_at", "listed_at" = "verified_at" WHERE "status" IN ('open', 'active', 'repaid', 'defaulted') AND "listed_at" IS NULL;
