CREATE TABLE "pool_reconciliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"pool_address" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"block_number" text,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pool_reconciliations_status_check" CHECK ("status" in ('matched', 'mismatched', 'unavailable'))
);
--> statement-breakpoint
ALTER TABLE "pool_reconciliations" ADD CONSTRAINT "pool_reconciliations_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pool_reconciliations_koperasi_idx" ON "pool_reconciliations" USING btree ("koperasi_id","checked_at");--> statement-breakpoint
CREATE INDEX "pool_reconciliations_checked_idx" ON "pool_reconciliations" USING btree ("checked_at");--> statement-breakpoint
-- Read and add only: a recorded check cannot be rewritten by the app.
GRANT SELECT, INSERT ON pool_reconciliations TO lokartha_app;
