CREATE TABLE "relayer_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"sender" text NOT NULL,
	"to_address" text NOT NULL,
	"function_name" text NOT NULL,
	"abi_ref" text NOT NULL,
	"args" jsonb NOT NULL,
	"application_id" uuid,
	"koperasi_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"tx_hash" text,
	"nonce" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relayer_jobs_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "relayer_jobs_sender_check" CHECK ("sender" in ('relayer', 'attestor', 'scorer', 'bridge')),
	CONSTRAINT "relayer_jobs_status_check" CHECK ("status" in ('queued', 'sent', 'confirmed', 'reverted', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "relayer_jobs" ADD CONSTRAINT "relayer_jobs_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relayer_jobs" ADD CONSTRAINT "relayer_jobs_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "relayer_jobs_status_idx" ON "relayer_jobs" USING btree ("status","created_at");
--> statement-breakpoint
-- lokartha_app reads, enqueues and updates jobs; lokartha_ics gets nothing.
GRANT SELECT, INSERT, UPDATE ON relayer_jobs TO lokartha_app;
