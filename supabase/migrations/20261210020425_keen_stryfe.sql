ALTER TABLE "direct_loans" ALTER COLUMN "apr_bps" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_wallet_reservations" ADD COLUMN "apr_bps" integer;--> statement-breakpoint
UPDATE "direct_wallet_reservations" SET "consumed_at" = now() WHERE "consumed_at" IS NULL;--> statement-breakpoint
UPDATE "direct_loans" SET "tenor_days" = least(36, greatest(3, ceil("tenor_days" / 30.0)))::integer * 30, "installment_days" = 30 WHERE "product" = 'cashflow' AND "status" IN ('verifying', 'open');--> statement-breakpoint
UPDATE "direct_loans" SET "apr_bps" = NULL WHERE "product" = 'cashflow' AND "status" IN ('verifying', 'open') AND NOT EXISTS (SELECT 1 FROM "direct_contributions" WHERE "direct_contributions"."loan_id" = "direct_loans"."id" AND "direct_contributions"."reversed_at" IS NULL);
