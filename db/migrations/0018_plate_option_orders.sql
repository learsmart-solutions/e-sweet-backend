-- The same dish can now sit on several lines of one order (one per plate), so order_items is keyed
-- by (order_id, position). Positions were always 0, 1, 2… per order, so every existing row fits.
-- Reordered by hand from drizzle-kit's output: the new key must exist before the foreign key
-- from order_item_options can point at it.
ALTER TABLE "order_items" DROP CONSTRAINT "order_items_pkey";
--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_pkey" PRIMARY KEY("order_id","position");
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "note" text;
--> statement-breakpoint
CREATE TABLE "order_item_options" (
	"order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"pick_position" integer NOT NULL,
	"option_id" uuid NOT NULL,
	"group_label" text NOT NULL,
	"name" text NOT NULL,
	"price_kobo" bigint NOT NULL,
	CONSTRAINT "order_item_options_pkey" PRIMARY KEY("order_id","position","pick_position"),
	CONSTRAINT "order_item_options_price_chk" CHECK ("order_item_options"."price_kobo" >= 0),
	CONSTRAINT "order_item_options_pick_position_chk" CHECK ("order_item_options"."pick_position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "order_item_options" ADD CONSTRAINT "order_item_options_line_fk" FOREIGN KEY ("order_id","position") REFERENCES "public"."order_items"("order_id","position") ON DELETE restrict ON UPDATE no action;
