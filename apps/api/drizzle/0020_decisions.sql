CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"principal" integer NOT NULL,
	"term_weeks" integer NOT NULL,
	"reason_hash" text NOT NULL,
	"override_reason" text,
	"decided_by" uuid NOT NULL,
	"commitment_id" uuid NOT NULL,
	"signed_score_id" uuid NOT NULL,
	"manager_required" boolean NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"relayer_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decisions_kind_check" CHECK ("kind" in ('approve')),
	CONSTRAINT "decisions_status_check" CHECK ("status" in ('open', 'submitted', 'superseded'))
);
--> statement-breakpoint
ALTER TABLE "prepared_approvals" DROP CONSTRAINT "prepared_approvals_action_check";--> statement-breakpoint
ALTER TABLE "signed_approvals" DROP CONSTRAINT "signed_approvals_action_check";--> statement-breakpoint
ALTER TABLE "credit_reviews" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD COLUMN "signer_role" text DEFAULT 'officer' NOT NULL;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD COLUMN "signer_role" text DEFAULT 'officer' NOT NULL;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_commitment_id_chain_commitments_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."chain_commitments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_signed_score_id_signed_scores_id_fk" FOREIGN KEY ("signed_score_id") REFERENCES "public"."signed_scores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_relayer_job_id_relayer_jobs_id_fk" FOREIGN KEY ("relayer_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_open_application_key" ON "decisions" USING btree ("application_id","kind") WHERE "decisions"."status" = 'open';--> statement-breakpoint
CREATE INDEX "decisions_application_idx" ON "decisions" USING btree ("application_id","created_at");--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "signed_approvals_decision_role_key" ON "signed_approvals" USING btree ("decision_id","signer_role") WHERE "signed_approvals"."decision_id" is not null;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_signer_role_check" CHECK ("signer_role" in ('officer', 'manager'));--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_action_check" CHECK ("action" in ('StartReview', 'Approve', 'Reject', 'Reverify', 'Cancel'));--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_signer_role_check" CHECK ("signer_role" in ('officer', 'manager'));--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_action_check" CHECK ("action" in ('StartReview', 'Approve', 'Reject', 'Reverify', 'Cancel'));
--> statement-breakpoint
-- Reviews signed before this column keep the time they were signed.
UPDATE "credit_reviews" SET "created_at" = "signed_at";--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing on the new table. A decision is only ever
-- marked superseded or submitted, and a signed approval only gets the job that carries it.
GRANT SELECT, INSERT ON decisions TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, relayer_job_id) ON decisions TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (consumed_by_job_id) ON signed_approvals TO lokartha_app;
