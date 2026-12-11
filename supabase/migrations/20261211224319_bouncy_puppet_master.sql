CREATE TABLE "direct_matches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"mandate_id" uuid NOT NULL,
	"lender_user_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"apr_bps" integer NOT NULL,
	"min_apr_bps" integer NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"job_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_matches_status_check" CHECK ("status" in ('pending', 'funding', 'funded', 'declined', 'expired', 'failed', 'void')),
	CONSTRAINT "direct_matches_mode_check" CHECK ("mode" in ('auto', 'manual')),
	CONSTRAINT "direct_matches_amount_check" CHECK ("amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "lender_mandates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"min_apr_bps" integer NOT NULL,
	"grades" text[] NOT NULL,
	"max_per_loan" bigint NOT NULL,
	"min_tenor_days" integer NOT NULL,
	"max_tenor_days" integer NOT NULL,
	"allocation" bigint NOT NULL,
	"mode" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"permit_job_key" text,
	"permit_deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lender_mandates_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "lender_mandates_mode_check" CHECK ("mode" in ('auto', 'manual')),
	CONSTRAINT "lender_mandates_rate_check" CHECK ("min_apr_bps" > 0),
	CONSTRAINT "lender_mandates_amounts_check" CHECK ("max_per_loan" > 0 and "allocation" > 0),
	CONSTRAINT "lender_mandates_tenor_check" CHECK ("min_tenor_days" > 0 and "max_tenor_days" >= "min_tenor_days")
);
--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "max_apr_bps" integer;--> statement-breakpoint
ALTER TABLE "direct_matches" ADD CONSTRAINT "direct_matches_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_matches" ADD CONSTRAINT "direct_matches_mandate_id_lender_mandates_id_fk" FOREIGN KEY ("mandate_id") REFERENCES "public"."lender_mandates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_matches" ADD CONSTRAINT "direct_matches_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lender_mandates" ADD CONSTRAINT "lender_mandates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "direct_matches_one_live" ON "direct_matches" USING btree ("loan_id","lender_user_id") WHERE "status" in ('pending', 'funding', 'funded');--> statement-breakpoint
CREATE INDEX "direct_matches_lender_idx" ON "direct_matches" USING btree ("lender_user_id");--> statement-breakpoint
CREATE INDEX "direct_matches_status_idx" ON "direct_matches" USING btree ("status");--> statement-breakpoint
CREATE INDEX "lender_mandates_active_idx" ON "lender_mandates" USING btree ("active");--> statement-breakpoint
-- The API writes mandates and matches; it never deletes them.
GRANT SELECT, INSERT, UPDATE ON "lender_mandates" TO lokartha_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "direct_matches" TO lokartha_app;
