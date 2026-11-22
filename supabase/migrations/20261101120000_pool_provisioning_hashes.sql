ALTER TABLE "pool_provisioning" ADD COLUMN "args_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "pool_provisioning" SET "args_hashes" = jsonb_build_array("args_hash");--> statement-breakpoint
ALTER TABLE "pool_provisioning" DROP COLUMN "args_hash";
