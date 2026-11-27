ALTER TABLE "withdrawals" ADD COLUMN "execute_reverts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "status_before_cancel" text;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_status_before_cancel_check" CHECK ("withdrawals"."status_before_cancel" is null or "withdrawals"."status_before_cancel" in ('pending', 'blocked'));--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_execute_reverts_check" CHECK ("withdrawals"."execute_reverts" >= 0);--> statement-breakpoint
GRANT UPDATE (execute_reverts, status_before_cancel) ON withdrawals TO lokartha_app;
