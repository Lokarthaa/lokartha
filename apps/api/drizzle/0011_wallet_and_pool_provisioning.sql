CREATE TABLE "koperasi_commitments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"salt_enc" text NOT NULL,
	"commitment" text NOT NULL,
	"preimage_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "koperasi_commitments_koperasi_kind_key" UNIQUE("koperasi_id","kind")
);
--> statement-breakpoint
CREATE TABLE "pool_provisioning" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"koperasi_id" uuid NOT NULL,
	"args_hash" text NOT NULL,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pool_provisioning_koperasi_id_unique" UNIQUE("koperasi_id")
);
--> statement-breakpoint
CREATE TABLE "wallet_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_challenges_nonce_unique" UNIQUE("nonce")
);
--> statement-breakpoint
ALTER TABLE "koperasi" ADD COLUMN "governance_address" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "wallet_address" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "wallet_bound_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "koperasi_commitments" ADD CONSTRAINT "koperasi_commitments_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool_provisioning" ADD CONSTRAINT "pool_provisioning_koperasi_id_koperasi_id_fk" FOREIGN KEY ("koperasi_id") REFERENCES "public"."koperasi"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_challenges" ADD CONSTRAINT "wallet_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wallet_challenges_user_idx" ON "wallet_challenges" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_wallet_address_lower_key" ON "users" USING btree (lower("wallet_address"));--> statement-breakpoint
ALTER TABLE "koperasi" ADD CONSTRAINT "koperasi_pool_address_unique" UNIQUE("pool_address");--> statement-breakpoint
ALTER TABLE "koperasi" ADD CONSTRAINT "koperasi_governance_address_unique" UNIQUE("governance_address");--> statement-breakpoint
-- lokartha_app only; lokartha_ics gets nothing. Challenges and commitments are never deleted.
GRANT SELECT, INSERT, UPDATE ON wallet_challenges, koperasi_commitments, pool_provisioning TO lokartha_app;
