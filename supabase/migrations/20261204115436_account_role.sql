ALTER TABLE "users" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role_check" CHECK ("users"."role" IS NULL OR "users"."role" IN ('borrower', 'lender'));--> statement-breakpoint
-- Existing accounts keep the side they already use: a borrower if they asked for a loan,
-- otherwise a lender if they funded one. An account that did both stays unset.
UPDATE "users" u SET "role" = 'borrower', "role_set_at" = now()
WHERE EXISTS (SELECT 1 FROM "direct_loans" l WHERE l."borrower_user_id" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "direct_contributions" c WHERE c."lender_user_id" = u."id");--> statement-breakpoint
UPDATE "users" u SET "role" = 'lender', "role_set_at" = now()
WHERE EXISTS (SELECT 1 FROM "direct_contributions" c WHERE c."lender_user_id" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "direct_loans" l WHERE l."borrower_user_id" = u."id");
