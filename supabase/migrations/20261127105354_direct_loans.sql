CREATE TABLE "direct_installments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"due_date" date NOT NULL,
	"principal" bigint NOT NULL,
	"interest" bigint NOT NULL,
	"paid" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "direct_installments_loan_seq_key" UNIQUE("loan_id","seq")
);
--> statement-breakpoint
CREATE TABLE "direct_loans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"borrower_user_id" uuid NOT NULL,
	"lender_user_id" uuid,
	"business_name" text NOT NULL,
	"purpose" text NOT NULL,
	"principal" bigint NOT NULL,
	"apr_bps" integer NOT NULL,
	"tenor_days" integer NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"funded_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_loans_status_check" CHECK ("status" in ('open', 'active', 'repaid', 'cancelled')),
	CONSTRAINT "direct_loans_lender_check" CHECK (("status" in ('active', 'repaid')) = ("lender_user_id" is not null) and "lender_user_id" is distinct from "borrower_user_id")
);
--> statement-breakpoint
ALTER TABLE "direct_installments" ADD CONSTRAINT "direct_installments_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_borrower_user_id_users_id_fk" FOREIGN KEY ("borrower_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_lender_user_id_users_id_fk" FOREIGN KEY ("lender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "direct_loans_one_unfinished" ON "direct_loans" USING btree ("borrower_user_id") WHERE "status" in ('open', 'active');--> statement-breakpoint
CREATE INDEX "direct_loans_status_idx" ON "direct_loans" USING btree ("status");--> statement-breakpoint
CREATE INDEX "direct_loans_lender_idx" ON "direct_loans" USING btree ("lender_user_id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON direct_loans, direct_installments TO lokartha_app;
