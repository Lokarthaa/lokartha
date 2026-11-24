CREATE TABLE "pool_prepared_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"action" text NOT NULL,
	"signer_user_id" uuid NOT NULL,
	"signer_role" text NOT NULL,
	"subject_hex" text NOT NULL,
	"params_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_prepared_approvals_user_nonce_key" UNIQUE("signer_user_id","nonce"),
	CONSTRAINT "pool_prepared_approvals_action_check" CHECK ("action" in ('Withdraw', 'CancelWithdrawal', 'ProposeChange', 'CancelChange', 'CancelRecovery')),
	CONSTRAINT "pool_prepared_approvals_subject_kind_check" CHECK ("subject_kind" in ('withdrawal', 'change', 'recovery')),
	CONSTRAINT "pool_prepared_approvals_signer_role_check" CHECK ("signer_role" in ('manager', 'supervisor', 'any_signer', 'manager_or_supervisor'))
);
--> statement-breakpoint
CREATE TABLE "pool_signed_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"action" text NOT NULL,
	"signer_user_id" uuid NOT NULL,
	"signer_address" text NOT NULL,
	"signer_role" text NOT NULL,
	"subject_hex" text NOT NULL,
	"params_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"signature" text NOT NULL,
	"consumed_by_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_signed_approvals_signer_nonce_key" UNIQUE("signer_address","nonce"),
	CONSTRAINT "pool_signed_approvals_action_check" CHECK ("action" in ('Withdraw', 'CancelWithdrawal', 'ProposeChange', 'CancelChange', 'CancelRecovery')),
	CONSTRAINT "pool_signed_approvals_subject_kind_check" CHECK ("subject_kind" in ('withdrawal', 'change', 'recovery')),
	CONSTRAINT "pool_signed_approvals_signer_role_check" CHECK ("signer_role" in ('officer', 'manager', 'supervisor'))
);
--> statement-breakpoint
ALTER TABLE "notifications_outbox" DROP CONSTRAINT "notifications_outbox_kind_check";--> statement-breakpoint
ALTER TABLE "notifications_outbox" ALTER COLUMN "application_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD COLUMN "koperasi_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD COLUMN "subject_id" uuid;--> statement-breakpoint
ALTER TABLE "pool_prepared_approvals" ADD CONSTRAINT "pool_prepared_approvals_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_prepared_approvals" ADD CONSTRAINT "pool_prepared_approvals_signer_user_id_users_id_fk" FOREIGN KEY ("signer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signed_approvals" ADD CONSTRAINT "pool_signed_approvals_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signed_approvals" ADD CONSTRAINT "pool_signed_approvals_signer_user_id_users_id_fk" FOREIGN KEY ("signer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signed_approvals" ADD CONSTRAINT "pool_signed_approvals_consumed_by_job_id_relayer_jobs_id_fk" FOREIGN KEY ("consumed_by_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pool_prepared_approvals_subject_idx" ON "pool_prepared_approvals" USING btree ("subject_id","action");--> statement-breakpoint
CREATE INDEX "pool_signed_approvals_subject_idx" ON "pool_signed_approvals" USING btree ("subject_id","action");--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_outbox_pool_notice_key" ON "notifications_outbox" USING btree ("recipient_user_id","kind","subject_id") WHERE "notifications_outbox"."subject_id" is not null;--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_subject_check" CHECK ("notifications_outbox"."application_id" is not null or "notifications_outbox"."koperasi_id" is not null);--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_kind_check" CHECK ("kind" in ('reminder_due_tomorrow', 'reminder_overdue', 'field_visit_task', 'restructure_option', 'default_ready', 'withdrawal_requested', 'withdrawal_paid', 'withdrawal_blocked', 'withdrawal_cancelled', 'change_proposed', 'change_executed', 'change_cancelled', 'change_superseded', 'recovery_proposed', 'recovery_executed', 'recovery_cancelled', 'pool_paused', 'pool_unpaused'));
--> statement-breakpoint
-- A prepared approval is written once and only marked used; a signed one only marked consumed by its job. lokartha_ics gets nothing.
GRANT SELECT, INSERT ON pool_prepared_approvals TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (used_at) ON pool_prepared_approvals TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON pool_signed_approvals TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (consumed_by_job_id) ON pool_signed_approvals TO lokartha_app;
