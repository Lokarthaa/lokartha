ALTER TABLE "chain_commitments" DROP CONSTRAINT "chain_commitments_application_kind_key";--> statement-breakpoint
ALTER TABLE "chain_commitments" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "chain_commitments" ADD CONSTRAINT "chain_commitments_application_kind_version_key" UNIQUE("application_id","kind","version");--> statement-breakpoint
ALTER TABLE "chain_commitments" ADD CONSTRAINT "chain_commitments_version_check" CHECK ("chain_commitments"."version" = 1 or "chain_commitments"."kind" in ('feature', 'decision'));