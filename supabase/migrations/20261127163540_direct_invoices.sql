CREATE TABLE "direct_invoices" (
	"loan_id" uuid PRIMARY KEY NOT NULL,
	"invoice_hmac" text NOT NULL,
	"buyer_name" text NOT NULL,
	"amount" bigint NOT NULL,
	"issue_date" date NOT NULL,
	"due_date" date NOT NULL,
	"buyer_payments" integer NOT NULL,
	"claim_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_invoices_claim_id_unique" UNIQUE("claim_id"),
	CONSTRAINT "direct_invoices_amount_check" CHECK ("amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "direct_loans" ADD COLUMN "product" text DEFAULT 'cashflow' NOT NULL;--> statement-breakpoint
ALTER TABLE "direct_invoices" ADD CONSTRAINT "direct_invoices_loan_id_direct_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."direct_loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_invoices_hmac_idx" ON "direct_invoices" USING btree ("invoice_hmac");--> statement-breakpoint
ALTER TABLE "direct_loans" ADD CONSTRAINT "direct_loans_product_check" CHECK ("product" in ('cashflow', 'invoice'));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "direct_invoices" TO lokartha_app;
