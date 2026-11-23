CREATE TABLE "pool_pause_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"koperasi_id" uuid,
	"action" text NOT NULL,
	"calldata_hash" text NOT NULL,
	"status" text DEFAULT 'prepared' NOT NULL,
	"tx_hash" text,
	"prepared_by" uuid NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_pause_events_tx_hash_unique" UNIQUE("tx_hash"),
	CONSTRAINT "pool_pause_events_scope_check" CHECK ("scope" in ('pool', 'global')),
	CONSTRAINT "pool_pause_events_action_check" CHECK ("action" in ('pause', 'unpause')),
	CONSTRAINT "pool_pause_events_status_check" CHECK ("status" in ('prepared', 'confirmed', 'discarded')),
	CONSTRAINT "pool_pause_events_koperasi_check" CHECK (("pool_pause_events"."scope" = 'pool') = ("pool_pause_events"."koperasi_id" is not null)),
	CONSTRAINT "pool_pause_events_confirmed_check" CHECK ("pool_pause_events"."status" <> 'confirmed' or ("pool_pause_events"."tx_hash" is not null and "pool_pause_events"."confirmed_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "pool_pause_events" ADD CONSTRAINT "pool_pause_events_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_pause_events" ADD CONSTRAINT "pool_pause_events_prepared_by_users_id_fk" FOREIGN KEY ("prepared_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pool_pause_events_target_idx" ON "pool_pause_events" USING btree ("scope","koperasi_id","action","status");--> statement-breakpoint
-- The API login records a pause event and confirms it; lokartha_ics gets nothing. What was prepared (scope, koperasi, action, calldata, who) never changes.
GRANT SELECT, INSERT ON pool_pause_events TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (status, tx_hash, confirmed_at) ON pool_pause_events TO lokartha_app;
