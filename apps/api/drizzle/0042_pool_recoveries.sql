CREATE TABLE "pool_recoveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"new_signers" jsonb NOT NULL,
	"old_signers" jsonb,
	"calldata_hash" text NOT NULL,
	"recovery_id" text,
	"status" text DEFAULT 'proposed' NOT NULL,
	"executable_at" timestamp with time zone,
	"proposed_by" uuid NOT NULL,
	"tx_hash" text,
	"execute_job_id" uuid,
	"cancel_job_id" uuid,
	"last_error" text,
	"execute_reverts" integer DEFAULT 0 NOT NULL,
	"status_before_cancel" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_recoveries_recovery_id_unique" UNIQUE("recovery_id"),
	CONSTRAINT "pool_recoveries_tx_hash_unique" UNIQUE("tx_hash"),
	CONSTRAINT "pool_recoveries_status_check" CHECK ("status" in ('proposed', 'pending', 'executing', 'executed', 'cancelling', 'cancelled', 'rejected')),
	CONSTRAINT "pool_recoveries_status_before_cancel_check" CHECK ("pool_recoveries"."status_before_cancel" is null or "pool_recoveries"."status_before_cancel" = 'pending'),
	CONSTRAINT "pool_recoveries_execute_reverts_check" CHECK ("pool_recoveries"."execute_reverts" >= 0),
	CONSTRAINT "pool_recoveries_recorded_check" CHECK ("pool_recoveries"."status" = 'proposed' or ("pool_recoveries"."recovery_id" is not null and "pool_recoveries"."tx_hash" is not null and "pool_recoveries"."executable_at" is not null and "pool_recoveries"."old_signers" is not null))
);
--> statement-breakpoint
ALTER TABLE "pool_recoveries" ADD CONSTRAINT "pool_recoveries_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_recoveries" ADD CONSTRAINT "pool_recoveries_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_recoveries" ADD CONSTRAINT "pool_recoveries_execute_job_id_relayer_jobs_id_fk" FOREIGN KEY ("execute_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_recoveries" ADD CONSTRAINT "pool_recoveries_cancel_job_id_relayer_jobs_id_fk" FOREIGN KEY ("cancel_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pool_recoveries_open_key" ON "pool_recoveries" USING btree ("koperasi_id") WHERE "pool_recoveries"."status" in ('proposed', 'pending', 'executing', 'cancelling');--> statement-breakpoint
CREATE INDEX "pool_recoveries_koperasi_idx" ON "pool_recoveries" USING btree ("koperasi_id","created_at");--> statement-breakpoint
CREATE INDEX "pool_recoveries_status_idx" ON "pool_recoveries" USING btree ("status");--> statement-breakpoint
-- The API login records a recovery and moves it along; lokartha_ics gets nothing. The signers it names, its calldata and who asked never change.
GRANT SELECT, INSERT ON pool_recoveries TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, old_signers, recovery_id, executable_at, tx_hash, execute_job_id, cancel_job_id, last_error, execute_reverts, status_before_cancel, updated_at) ON pool_recoveries TO lokartha_app;
