ALTER TABLE "relayer_jobs" DROP CONSTRAINT "relayer_jobs_status_check";--> statement-breakpoint
ALTER TABLE "relayer_jobs" ADD COLUMN "raw_tx" text;--> statement-breakpoint
ALTER TABLE "relayer_jobs" ADD CONSTRAINT "relayer_jobs_status_check" CHECK ("status" in ('queued', 'sending', 'sent', 'confirmed', 'reverted', 'failed', 'needs_reconcile'));