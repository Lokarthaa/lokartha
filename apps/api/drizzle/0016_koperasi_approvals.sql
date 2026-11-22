CREATE TABLE "prepared_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"nonce" text NOT NULL,
	"params_hash" text NOT NULL,
	"commitment" text,
	"deadline" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepared_approvals_user_nonce_key" UNIQUE("user_id","nonce"),
	CONSTRAINT "prepared_approvals_action_check" CHECK ("action" in ('StartReview', 'Reject', 'Reverify', 'Cancel'))
);
--> statement-breakpoint
CREATE TABLE "signed_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"action" text NOT NULL,
	"signer_user_id" uuid NOT NULL,
	"signer_address" text NOT NULL,
	"params_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"signature" text NOT NULL,
	"consumed_by_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signed_approvals_signer_nonce_key" UNIQUE("signer_address","nonce"),
	CONSTRAINT "signed_approvals_action_check" CHECK ("action" in ('StartReview', 'Reject', 'Reverify', 'Cancel'))
);
--> statement-breakpoint
ALTER TABLE "credit_scores" DROP CONSTRAINT "credit_scores_application_id_unique";--> statement-breakpoint
ALTER TABLE "credit_scores" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "signed_scores" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepared_approvals" ADD CONSTRAINT "prepared_approvals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_signer_user_id_users_id_fk" FOREIGN KEY ("signer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD CONSTRAINT "signed_approvals_consumed_by_job_id_relayer_jobs_id_fk" FOREIGN KEY ("consumed_by_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_scores_live_application_key" ON "credit_scores" USING btree ("application_id") WHERE "credit_scores"."superseded_at" is null;--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing on the new tables. A prepared approval is
-- updated once, when its signature is used; a signed approval is never changed.
GRANT SELECT, INSERT, UPDATE ON prepared_approvals TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT ON signed_approvals TO lokartha_app;--> statement-breakpoint
-- A score is never rewritten; only the mark that a reverification replaced it can be set.
GRANT UPDATE (superseded_at) ON credit_scores TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (superseded_at) ON signed_scores TO lokartha_app;
