ALTER TABLE "collection_case_events" DROP CONSTRAINT "collection_case_events_to_check";--> statement-breakpoint
ALTER TABLE "collection_case_events" DROP CONSTRAINT "collection_case_events_from_check";--> statement-breakpoint
ALTER TABLE "collection_cases" DROP CONSTRAINT "collection_cases_stage_check";--> statement-breakpoint
ALTER TABLE "prepared_approvals" DROP CONSTRAINT "prepared_approvals_action_check";--> statement-breakpoint
ALTER TABLE "signed_approvals" DROP CONSTRAINT "signed_approvals_action_check";--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD COLUMN "action_params" jsonb;--> statement-breakpoint
ALTER TABLE "collection_case_events" ADD CONSTRAINT "collection_case_events_to_check" CHECK ("to_stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready', 'written_off'));--> statement-breakpoint
ALTER TABLE "collection_case_events" ADD CONSTRAINT "collection_case_events_from_check" CHECK ("collection_case_events"."from_stage" is null or "from_stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready', 'written_off'));--> statement-breakpoint
ALTER TABLE "collection_cases" ADD CONSTRAINT "collection_cases_stage_check" CHECK ("stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready', 'written_off'));--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_action_check" CHECK ("action" in ('StartReview', 'Approve', 'Reject', 'Reverify', 'Cancel', 'Restructure', 'MarkDefault', 'WriteDown'));--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_action_check" CHECK ("action" in ('StartReview', 'Approve', 'Reject', 'Reverify', 'Cancel', 'Restructure', 'MarkDefault', 'WriteDown'));