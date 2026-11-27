ALTER TABLE "pool_recoveries" ADD COLUMN "retry_after" timestamp with time zone;--> statement-breakpoint
-- Only the sweeper moves the time a failing recovery waits until; lokartha_ics still gets nothing.
GRANT UPDATE (retry_after) ON pool_recoveries TO lokartha_app;
