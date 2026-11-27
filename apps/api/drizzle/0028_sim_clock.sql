CREATE TABLE "sim_clock" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"offset_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sim_clock_single_row_check" CHECK ("sim_clock"."id" = 1),
	CONSTRAINT "sim_clock_offset_check" CHECK ("sim_clock"."offset_ms" >= 0)
);
--> statement-breakpoint
-- One row, seeded here. The API login may read it and change only the offset
-- and its timestamp; lokartha_ics gets nothing. A trigger keeps the offset
-- from ever going down, even for a direct update.
INSERT INTO "sim_clock" ("id", "offset_ms") VALUES (1, 0);--> statement-breakpoint
GRANT SELECT ON sim_clock TO lokartha_app;--> statement-breakpoint
GRANT UPDATE (offset_ms, updated_at) ON sim_clock TO lokartha_app;--> statement-breakpoint
CREATE FUNCTION sim_clock_forward_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.offset_ms < OLD.offset_ms THEN
    RAISE EXCEPTION 'the simulated clock only moves forward'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER sim_clock_forward_only BEFORE UPDATE ON sim_clock
  FOR EACH ROW EXECUTE FUNCTION sim_clock_forward_only();
