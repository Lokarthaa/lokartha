CREATE TABLE "reclaim_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"target_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reclaim_sessions_purpose_check" CHECK ("purpose" in ('application', 'direct')),
	CONSTRAINT "reclaim_sessions_kind_check" CHECK ("kind" in ('bank', 'qris', 'payroll', 'ideb')),
	CONSTRAINT "reclaim_sessions_status_check" CHECK ("status" in ('pending', 'success', 'rejected', 'error', 'cancelled', 'expired', 'invalid'))
);
--> statement-breakpoint
CREATE INDEX "reclaim_sessions_target_idx" ON "reclaim_sessions" USING btree ("purpose","target_id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON reclaim_sessions TO lokartha_app;
