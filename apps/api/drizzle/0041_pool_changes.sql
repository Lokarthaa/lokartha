CREATE TABLE "pool_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"params" jsonb NOT NULL,
	"payload" text NOT NULL,
	"change_id" text,
	"status" text DEFAULT 'signing' NOT NULL,
	"executable_at" timestamp with time zone,
	"proposed_by" uuid NOT NULL,
	"propose_job_id" uuid,
	"execute_job_id" uuid,
	"cancel_job_id" uuid,
	"last_error" text,
	"execute_reverts" integer DEFAULT 0 NOT NULL,
	"status_before_cancel" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_changes_change_id_unique" UNIQUE("change_id"),
	CONSTRAINT "pool_changes_kind_check" CHECK ("kind" in ('AddSigner', 'RemoveSigner', 'SetParams', 'SetWithdrawalAccount', 'SetOffRamp')),
	CONSTRAINT "pool_changes_status_check" CHECK ("status" in ('signing', 'proposing', 'pending', 'executing', 'executed', 'cancelling', 'cancelled', 'superseded', 'rejected')),
	CONSTRAINT "pool_changes_status_before_cancel_check" CHECK ("pool_changes"."status_before_cancel" is null or "pool_changes"."status_before_cancel" = 'pending'),
	CONSTRAINT "pool_changes_execute_reverts_check" CHECK ("pool_changes"."execute_reverts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "koperasi_commitments" DROP CONSTRAINT "koperasi_commitments_koperasi_kind_key";--> statement-breakpoint
ALTER TABLE "koperasi_commitments" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "koperasi_commitments" ADD COLUMN "active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "pool_changes" ADD CONSTRAINT "pool_changes_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_changes" ADD CONSTRAINT "pool_changes_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_changes" ADD CONSTRAINT "pool_changes_propose_job_id_relayer_jobs_id_fk" FOREIGN KEY ("propose_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_changes" ADD CONSTRAINT "pool_changes_execute_job_id_relayer_jobs_id_fk" FOREIGN KEY ("execute_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_changes" ADD CONSTRAINT "pool_changes_cancel_job_id_relayer_jobs_id_fk" FOREIGN KEY ("cancel_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pool_changes_koperasi_idx" ON "pool_changes" USING btree ("koperasi_id","created_at");--> statement-breakpoint
CREATE INDEX "pool_changes_status_idx" ON "pool_changes" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "koperasi_commitments_active_key" ON "koperasi_commitments" USING btree ("koperasi_id","kind") WHERE "koperasi_commitments"."active";--> statement-breakpoint
ALTER TABLE "koperasi_commitments" ADD CONSTRAINT "koperasi_commitments_koperasi_kind_version_key" UNIQUE("koperasi_id","kind","version");--> statement-breakpoint
ALTER TABLE "koperasi_commitments" ADD CONSTRAINT "koperasi_commitments_version_check" CHECK ("koperasi_commitments"."version" >= 1);--> statement-breakpoint
-- The API login records a change and moves it along; lokartha_ics gets nothing. What kind it is and what it says never change.
GRANT SELECT, INSERT ON pool_changes TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, change_id, executable_at, propose_job_id, execute_job_id, cancel_job_id, last_error, execute_reverts, status_before_cancel, updated_at) ON pool_changes TO lokartha_app;--> statement-breakpoint
-- A commitment is only ever switched on, when the change that sets it is executed; its value and salt never change.
GRANT UPDATE (active) ON koperasi_commitments TO lokartha_app;
