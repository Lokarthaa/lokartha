CREATE TABLE "signed_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"score" jsonb NOT NULL,
	"attestation_ids" jsonb NOT NULL,
	"signature" text NOT NULL,
	"digest" text NOT NULL,
	"nonce" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attestations" ADD COLUMN "recorded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "signed_scores" ADD CONSTRAINT "signed_scores_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signed_scores_application_idx" ON "signed_scores" USING btree ("application_id","created_at");--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing. A signed score is written once and never changed.
GRANT SELECT, INSERT ON signed_scores TO lokartha_app;
