CREATE TABLE "reconciliation_alarms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"amount" bigint NOT NULL,
	"details" jsonb NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"note" text,
	CONSTRAINT "reconciliation_alarms_kind_check" CHECK ("kind" in ('escrow_mismatch', 'deposit_held', 'qris_gap')),
	CONSTRAINT "reconciliation_alarms_amount_check" CHECK ("reconciliation_alarms"."amount" >= 0),
	CONSTRAINT "reconciliation_alarms_resolved_check" CHECK (("reconciliation_alarms"."resolved_at" is null) = ("reconciliation_alarms"."note" is null) and ("reconciliation_alarms"."resolved_at" is not null or "reconciliation_alarms"."resolved_by" is null))
);
--> statement-breakpoint
CREATE TABLE "reconciliation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"sim_day" date NOT NULL,
	"status" text NOT NULL,
	"pool_units" numeric(40, 0) NOT NULL,
	"in_flight_units" numeric(40, 0) NOT NULL,
	"escrow_units" numeric(40, 0) NOT NULL,
	"difference_units" numeric(40, 0) NOT NULL,
	"held_deposits" integer NOT NULL,
	"qris_gap_units" numeric(40, 0) NOT NULL,
	"details" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_runs_koperasi_day_key" UNIQUE("koperasi_id","sim_day"),
	CONSTRAINT "reconciliation_runs_status_check" CHECK ("status" in ('ok', 'mismatch')),
	CONSTRAINT "reconciliation_runs_amounts_check" CHECK ("reconciliation_runs"."pool_units" >= 0 and "reconciliation_runs"."in_flight_units" >= 0 and "reconciliation_runs"."escrow_units" >= 0 and "reconciliation_runs"."held_deposits" >= 0)
);
--> statement-breakpoint
ALTER TABLE "notifications_outbox" DROP CONSTRAINT "notifications_outbox_kind_check";--> statement-breakpoint
ALTER TABLE "notifications_outbox" DROP CONSTRAINT "notifications_outbox_subject_check";--> statement-breakpoint
ALTER TABLE "reconciliation_alarms" ADD CONSTRAINT "reconciliation_alarms_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_alarms" ADD CONSTRAINT "reconciliation_alarms_run_id_reconciliation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."reconciliation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_alarms" ADD CONSTRAINT "reconciliation_alarms_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_runs" ADD CONSTRAINT "reconciliation_runs_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_alarms_open_key" ON "reconciliation_alarms" USING btree ("koperasi_id","kind","dedupe_key") WHERE "reconciliation_alarms"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "reconciliation_alarms_koperasi_idx" ON "reconciliation_alarms" USING btree ("koperasi_id","opened_at");--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_kind_check" CHECK ("kind" in ('reminder_due_tomorrow', 'reminder_overdue', 'field_visit_task', 'restructure_option', 'default_ready', 'withdrawal_requested', 'withdrawal_paid', 'withdrawal_blocked', 'withdrawal_cancelled', 'change_proposed', 'change_executed', 'change_cancelled', 'change_superseded', 'recovery_proposed', 'recovery_executed', 'recovery_cancelled', 'pool_paused', 'pool_unpaused', 'reconciliation_alarm'));--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_subject_check" CHECK (("kind" in ('reminder_due_tomorrow', 'reminder_overdue', 'field_visit_task', 'restructure_option', 'default_ready') and "notifications_outbox"."application_id" is not null and "notifications_outbox"."koperasi_id" is null and "notifications_outbox"."subject_id" is null) or ("kind" in ('withdrawal_requested', 'withdrawal_paid', 'withdrawal_blocked', 'withdrawal_cancelled', 'change_proposed', 'change_executed', 'change_cancelled', 'change_superseded', 'recovery_proposed', 'recovery_executed', 'recovery_cancelled', 'pool_paused', 'pool_unpaused', 'reconciliation_alarm') and "notifications_outbox"."koperasi_id" is not null and "notifications_outbox"."subject_id" is not null and "notifications_outbox"."application_id" is null));--> statement-breakpoint
-- The API login writes a day's run and its alarms; lokartha_ics gets nothing. Only the figures of a run and the resolution of an alarm change after the row is made.
GRANT SELECT, INSERT ON reconciliation_runs TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, pool_units, in_flight_units, escrow_units, difference_units, held_deposits, qris_gap_units, details, updated_at) ON reconciliation_runs TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON reconciliation_alarms TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (resolved_at, resolved_by, note) ON reconciliation_alarms TO lokartha_app;
