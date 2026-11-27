CREATE TABLE "field_visits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"officer_user_id" uuid NOT NULL,
	"form" jsonb NOT NULL,
	"photo_meta" jsonb NOT NULL,
	"location_enc" text NOT NULL,
	"distance_m" integer,
	"flags" jsonb NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "borrowers" ADD COLUMN "business_location_enc" text;--> statement-breakpoint
ALTER TABLE "field_visits" ADD CONSTRAINT "field_visits_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_visits" ADD CONSTRAINT "field_visits_officer_user_id_users_id_fk" FOREIGN KEY ("officer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "field_visits_application_idx" ON "field_visits" USING btree ("application_id","created_at");--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing. A field visit is written once and never changed.
GRANT SELECT, INSERT ON field_visits TO lokartha_app;
