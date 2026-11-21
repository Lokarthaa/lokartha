ALTER TABLE "credit_scores" ADD COLUMN "input_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_observations" ADD CONSTRAINT "credit_observations_application_id_unique" UNIQUE("application_id");--> statement-breakpoint
ALTER TABLE "extracted_features" ADD CONSTRAINT "extracted_features_application_id_unique" UNIQUE("application_id");--> statement-breakpoint
ALTER TABLE "ics_inputs" ADD CONSTRAINT "ics_inputs_application_id_unique" UNIQUE("application_id");