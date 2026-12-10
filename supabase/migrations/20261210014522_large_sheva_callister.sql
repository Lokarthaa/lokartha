ALTER TABLE "applications" RENAME COLUMN "tenor_weeks" TO "tenor_months";--> statement-breakpoint
ALTER TABLE "pool_loans" RENAME COLUMN "term_weeks" TO "term_months";--> statement-breakpoint
ALTER TABLE "applications" DROP CONSTRAINT "applications_tenor_weeks_check";--> statement-breakpoint
ALTER TABLE "applications" DROP CONSTRAINT "applications_tenor_days_check";--> statement-breakpoint
-- The renamed columns still hold week counts: convert them to whole months of 30 days, at least 3.
-- An application keeps its days when it has them (`tenor_days`), else its weeks (now in `tenor_months`).
UPDATE "applications" SET "tenor_months" = greatest(3, ceil(coalesce("tenor_days", "tenor_months" * 7) / 30.0))::integer;--> statement-breakpoint
-- A micro application's days are always 30 months; a small (bullet) application keeps its invoice days.
UPDATE "applications" SET "tenor_days" = "tenor_months" * 30 WHERE "segment" = 'micro' AND "tenor_days" IS NOT NULL;--> statement-breakpoint
UPDATE "pool_loans" SET "term_months" = greatest(3, ceil("term_months" * 7 / 30.0))::integer;--> statement-breakpoint
-- A loan that has no schedule yet is priced again in whole months; one already running keeps the weekly
-- days and rows it was made with, and only its `repayment` label follows the rename.
UPDATE "loans" SET "tenor_days" = greatest(3, ceil("tenor_days" / 30.0))::integer * 30 WHERE "repayment" = 'weekly' AND "status" IN ('under_review', 'awaiting_funding');--> statement-breakpoint
UPDATE "loans" SET "repayment" = 'monthly' WHERE "repayment" = 'weekly';--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_months_check" CHECK ("applications"."tenor_months" between 3 and 36);--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_days_check" CHECK ("applications"."tenor_days" is null or "applications"."tenor_days" between 14 and 1080);
