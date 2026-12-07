CREATE TABLE "order_day_numbers" (
	"day" date PRIMARY KEY NOT NULL,
	"last_number" integer NOT NULL,
	CONSTRAINT "order_day_numbers_positive_chk" CHECK ("order_day_numbers"."last_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "kitchen_day" date;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "daily_number" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "orders_daily_number_key" ON "orders" USING btree ("kitchen_day","daily_number") WHERE "orders"."daily_number" is not null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_daily_number_chk" CHECK (("orders"."kitchen_day" is null) = ("orders"."daily_number" is null) and ("orders"."daily_number" is null or "orders"."daily_number" > 0));