CREATE TABLE "pool_loans" (
	"loan_id" uuid PRIMARY KEY NOT NULL,
	"pool_address" text NOT NULL,
	"governance_address" text NOT NULL,
	"chain_loan_id" text NOT NULL,
	"stage" text NOT NULL,
	"term_weeks" integer NOT NULL,
	"total_due_units" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_loans_stage_check" CHECK ("stage" in ('review', 'funding', 'approving', 'disbursing', 'active', 'repaid', 'defaulted', 'written_off'))
);
--> statement-breakpoint
CREATE TABLE "pool_signature_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"loan_event_id" uuid,
	"status" text DEFAULT 'collecting' NOT NULL,
	"payload" jsonb NOT NULL,
	"signatures" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"deadline" bigint NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_signature_requests_kind_check" CHECK ("kind" in ('approve', 'restructure', 'default')),
	CONSTRAINT "pool_signature_requests_status_check" CHECK ("status" in ('collecting', 'submitted', 'done', 'replaced'))
);
--> statement-breakpoint
ALTER TABLE "pool_loans" ADD CONSTRAINT "pool_loans_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signature_requests" ADD CONSTRAINT "pool_signature_requests_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signature_requests" ADD CONSTRAINT "pool_signature_requests_loan_event_id_loan_events_id_fk" FOREIGN KEY ("loan_event_id") REFERENCES "public"."loan_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_signature_requests" ADD CONSTRAINT "pool_signature_requests_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pool_signature_requests_loan_idx" ON "pool_signature_requests" USING btree ("loan_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pool_signature_requests_open_key" ON "pool_signature_requests" USING btree ("loan_id") WHERE status = 'collecting';
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "pool_loans", "pool_signature_requests" TO lokartha_app;
