DROP INDEX "signed_approvals_decision_role_key";--> statement-breakpoint
ALTER TABLE "signed_approvals" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "signed_approvals_decision_role_key" ON "signed_approvals" USING btree ("decision_id","signer_role") WHERE "signed_approvals"."decision_id" is not null and "signed_approvals"."superseded_at" is null;--> statement-breakpoint
-- A signature is only ever marked superseded; lokartha_ics gets nothing.
GRANT UPDATE (superseded_at) ON signed_approvals TO lokartha_app;
