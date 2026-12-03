ALTER TABLE "pool_signed_approvals" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
-- A signature of a dropped withdrawal is marked void; no other column of the row changes.
GRANT UPDATE (voided_at) ON pool_signed_approvals TO lokartha_app;
