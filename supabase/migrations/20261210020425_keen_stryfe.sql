ALTER TABLE "direct_loans" ALTER COLUMN "apr_bps" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_wallet_reservations" ADD COLUMN "apr_bps" integer;--> statement-breakpoint
UPDATE "direct_wallet_reservations" SET "consumed_at" = now() WHERE "consumed_at" IS NULL;--> statement-breakpoint
UPDATE "direct_loans" SET "status" = 'cancelled', "closed_at" = now() WHERE "product" = 'cashflow' AND "status" = 'verifying' AND "income_claim_id" IS NOT NULL;--> statement-breakpoint
UPDATE "direct_loans" SET "tenor_days" = least(36, greatest(3, ceil("tenor_days" / 30.0)))::integer * 30, "installment_days" = 30, "apr_bps" = NULL WHERE "product" = 'cashflow' AND "status" = 'verifying' AND "income_claim_id" IS NULL;--> statement-breakpoint
UPDATE "direct_loans" SET "listed_at" = now() - interval '30 days' WHERE "product" = 'cashflow' AND "status" = 'open';
