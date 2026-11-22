CREATE TABLE "attestations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_proof_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"attestation_id" text,
	"commitment" text NOT NULL,
	"salt_enc" text NOT NULL,
	"period_end" integer NOT NULL,
	"nullifier" text NOT NULL,
	"relayer_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attestations_source_proof_id_unique" UNIQUE("source_proof_id"),
	CONSTRAINT "attestations_attestation_id_unique" UNIQUE("attestation_id"),
	CONSTRAINT "attestations_nullifier_unique" UNIQUE("nullifier")
);
--> statement-breakpoint
CREATE TABLE "chain_commitments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"salt_enc" text NOT NULL,
	"commitment" text NOT NULL,
	"preimage_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chain_commitments_application_kind_key" UNIQUE("application_id","kind"),
	CONSTRAINT "chain_commitments_kind_check" CHECK ("kind" in ('application', 'consent', 'feature', 'decision', 'terms'))
);
--> statement-breakpoint
ALTER TABLE "applications" DROP CONSTRAINT "applications_status_check";--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_source_proof_id_source_proofs_id_fk" FOREIGN KEY ("source_proof_id") REFERENCES "public"."source_proofs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_relayer_job_id_relayer_jobs_id_fk" FOREIGN KEY ("relayer_job_id") REFERENCES "public"."relayer_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chain_commitments" ADD CONSTRAINT "chain_commitments_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_status_check" CHECK ("status" in ('draft', 'submitted', 'under_review', 'approved', 'rejected', 'cancelled', 'active'));--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing. Commitments are never changed once written;
-- an attestation row is updated once, when its job confirms.
GRANT SELECT, INSERT ON chain_commitments TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attestations TO lokartha_app;
