ALTER TABLE "users" ADD COLUMN "saldo_address" text;--> statement-breakpoint
CREATE UNIQUE INDEX "users_saldo_address_lower_key" ON "users" USING btree (lower("saldo_address"));