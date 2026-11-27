ALTER TABLE "fiat_deposits" ADD COLUMN "recorded_sim_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- A deposit made before the column is held from the time it was created.
UPDATE "fiat_deposits" SET "recorded_sim_at" = "created_at";
