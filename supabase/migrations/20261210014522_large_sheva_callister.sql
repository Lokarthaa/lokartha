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
-- A loan that has no schedule yet is priced again in whole months, and its senior entitlement with it:
-- `seniorEntitlement` is senior + round(senior * rate_bps * days / (10000 * 365)), written here with
-- integer division as floor((2n + d) / 2d), the same rounding. A running loan keeps the weekly days, rows
-- and entitlement it was made with; only its `repayment` label follows the rename.
UPDATE "loans" AS l SET "tenor_days" = n."days", "senior_owed" = l."senior_amount" + (l."senior_amount"::bigint * l."senior_rate_bps" * n."days" * 2 + 3650000) / 7300000 FROM (SELECT "id", greatest(3, ceil("tenor_days" / 30.0))::integer * 30 AS "days" FROM "loans") AS n WHERE n."id" = l."id" AND l."repayment" = 'weekly' AND l."status" IN ('under_review', 'awaiting_funding');--> statement-breakpoint
UPDATE "loans" SET "repayment" = 'monthly' WHERE "repayment" = 'weekly';--> statement-breakpoint
-- A stored score is read back with the current schema: `termWeeks` becomes `recommendedMonths` (0 stays 0)
-- and the per-grade rates become the new grade rates. `rulesVersion` stays, marking the rules it was scored by.
UPDATE "credit_scores" SET "result" = jsonb_set(jsonb_set("result" - 'termWeeks', '{recommendedMonths}', to_jsonb(CASE WHEN ("result"->>'termWeeks')::integer = 0 THEN 0 ELSE greatest(3, ceil(("result"->>'termWeeks')::integer * 7 / 30.0))::integer END)), '{aprBpsByGrade}', '{"A": 900, "B": 1050, "C": 1200}'::jsonb) WHERE "result"->'termWeeks' IS NOT NULL;--> statement-breakpoint
-- An open signature request holds week-based call arguments: drop it, the loan asks for a new one.
UPDATE "pool_signature_requests" SET "status" = 'replaced' WHERE "status" = 'collecting';--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_months_check" CHECK ("applications"."tenor_months" between 3 and 36);--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_tenor_days_check" CHECK ("applications"."tenor_days" is null or "applications"."tenor_days" between 14 and 1080);
