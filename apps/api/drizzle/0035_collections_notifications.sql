CREATE TABLE "collection_case_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"sim_day" date NOT NULL,
	"from_stage" text,
	"to_stage" text NOT NULL,
	"days_past_due" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_case_events_to_check" CHECK ("to_stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready')),
	CONSTRAINT "collection_case_events_from_check" CHECK ("collection_case_events"."from_stage" is null or "from_stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready'))
);
--> statement-breakpoint
CREATE TABLE "collection_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"days_past_due" integer NOT NULL,
	"stage_entered_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_cases_application_id_unique" UNIQUE("application_id"),
	CONSTRAINT "collection_cases_stage_check" CHECK ("stage" in ('current', 'reminder', 'field_visit', 'restructure_option', 'late', 'default_ready')),
	CONSTRAINT "collection_cases_dpd_check" CHECK ("collection_cases"."days_past_due" >= 0)
);
--> statement-breakpoint
CREATE TABLE "notifications_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recipient_user_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"sim_day" date NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "notifications_outbox_recipient_loan_kind_day_key" UNIQUE("recipient_user_id","application_id","kind","sim_day"),
	CONSTRAINT "notifications_outbox_kind_check" CHECK ("kind" in ('reminder_due_tomorrow', 'reminder_overdue', 'field_visit_task', 'restructure_option', 'default_ready'))
);
--> statement-breakpoint
ALTER TABLE "collection_case_events" ADD CONSTRAINT "collection_case_events_case_id_collection_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."collection_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_cases" ADD CONSTRAINT "collection_cases_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications_outbox" ADD CONSTRAINT "notifications_outbox_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_case_events_case_idx" ON "collection_case_events" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_outbox_recipient_idx" ON "notifications_outbox" USING btree ("recipient_user_id","created_at");--> statement-breakpoint
-- The API login moves a case along and writes its history; lokartha_ics gets nothing.
GRANT SELECT, INSERT ON collection_cases TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (stage, days_past_due, stage_entered_on, updated_at) ON collection_cases TO lokartha_app;--> statement-breakpoint
-- The history is append-only: read and insert, never change or delete.
GRANT SELECT, INSERT ON collection_case_events TO lokartha_app;--> statement-breakpoint
-- A notification is written once and only marked read afterwards.
GRANT SELECT, INSERT ON notifications_outbox TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (read_at) ON notifications_outbox TO lokartha_app;
