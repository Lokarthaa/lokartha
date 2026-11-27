ALTER TABLE "pool_pause_events" ADD COLUMN "recorded_at" timestamp with time zone;--> statement-breakpoint
-- An event confirmed before the column is placed where it was prepared.
UPDATE "pool_pause_events" SET "recorded_at" = "created_at" WHERE "status" = 'confirmed';--> statement-breakpoint
GRANT UPDATE (recorded_at) ON pool_pause_events TO lokartha_app;
