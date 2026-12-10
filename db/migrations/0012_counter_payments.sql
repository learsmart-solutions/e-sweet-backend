ALTER TABLE "orders" DROP CONSTRAINT "orders_contact_chk";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "confirmed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "payer_name" text;--> statement-breakpoint
CREATE INDEX "payments_manual_paid_idx" ON "payments" USING btree ("paid_at") WHERE "payments"."provider" = 'manual';--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_contact_chk" CHECK ("orders"."anonymised_at" is not null or "orders"."source" = 'walk_in_counter' or ("orders"."customer_name" is not null and "orders"."customer_phone" is not null));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_manual_chk" CHECK ("payments"."provider" <> 'manual' or ("payments"."status" = 'succeeded' and "payments"."confirmed_by_staff_id" is not null and "payments"."channel" in ('bank_transfer','card','cash')));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_payer_name_len_chk" CHECK ("payments"."payer_name" is null or char_length("payments"."payer_name") between 1 and 100);