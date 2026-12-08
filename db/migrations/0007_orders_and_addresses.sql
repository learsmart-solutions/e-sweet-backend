CREATE TABLE "addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"street" text NOT NULL,
	"area" text NOT NULL,
	"state" text NOT NULL,
	"directions" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addresses_label_len_chk" CHECK (char_length("addresses"."label") between 1 and 30),
	CONSTRAINT "addresses_street_len_chk" CHECK (char_length("addresses"."street") between 1 and 200),
	CONSTRAINT "addresses_area_len_chk" CHECK (char_length("addresses"."area") between 1 and 100),
	CONSTRAINT "addresses_state_len_chk" CHECK (char_length("addresses"."state") between 1 and 50),
	CONSTRAINT "addresses_directions_len_chk" CHECK ("addresses"."directions" is null or char_length("addresses"."directions") <= 300)
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "idempotency_keys_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid,
	"staff_id" uuid,
	"key" uuid NOT NULL,
	"endpoint" text NOT NULL,
	"request_hash" text NOT NULL,
	"order_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_endpoint_chk" CHECK ("idempotency_keys"."endpoint" in ('create_web_order','create_counter_order')),
	CONSTRAINT "idempotency_keys_one_actor_chk" CHECK (("idempotency_keys"."user_id" is null) <> ("idempotency_keys"."staff_id" is null)),
	CONSTRAINT "idempotency_keys_endpoint_actor_chk" CHECK (("idempotency_keys"."endpoint" = 'create_web_order') = ("idempotency_keys"."user_id" is not null)),
	CONSTRAINT "idempotency_keys_hash_chk" CHECK ("idempotency_keys"."request_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" uuid,
	"actor_role" text,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_events_status_chk" CHECK (("order_events"."from_status" is null or "order_events"."from_status" in ('awaiting_payment','received','preparing','ready','out_for_delivery','completed','cancelled','rejected','expired')) and "order_events"."to_status" in ('awaiting_payment','received','preparing','ready','out_for_delivery','completed','cancelled','rejected','expired')),
	CONSTRAINT "order_events_actor_kind_chk" CHECK ("order_events"."actor_kind" in ('customer','staff','system')),
	CONSTRAINT "order_events_staff_actor_chk" CHECK (("order_events"."actor_kind" = 'staff') = ("order_events"."actor_id" is not null)),
	CONSTRAINT "order_events_reason_chk" CHECK ("order_events"."to_status" not in ('cancelled','rejected') or "order_events"."reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "order_feed" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "order_feed_singleton_chk" CHECK ("order_feed"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"order_id" uuid NOT NULL,
	"menu_item_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"unit_price_kobo" bigint NOT NULL,
	"quantity" integer NOT NULL,
	"needs_pack" boolean NOT NULL,
	CONSTRAINT "order_items_pkey" PRIMARY KEY("order_id","menu_item_id"),
	CONSTRAINT "order_items_quantity_chk" CHECK ("order_items"."quantity" between 1 and 50),
	CONSTRAINT "order_items_position_chk" CHECK ("order_items"."position" >= 0),
	CONSTRAINT "order_items_price_chk" CHECK ("order_items"."unit_price_kobo" > 0)
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"user_id" uuid,
	"created_by_staff_id" uuid,
	"source" text NOT NULL,
	"fulfilment_type" text NOT NULL,
	"scheduled_for" timestamp with time zone,
	"status" text DEFAULT 'awaiting_payment' NOT NULL,
	"customer_name" text,
	"customer_phone" text,
	"delivery_street" text,
	"delivery_area" text,
	"delivery_state" text,
	"delivery_directions" text,
	"kitchen_note" text,
	"subtotal_kobo" bigint NOT NULL,
	"pack_count" integer NOT NULL,
	"pack_unit_fee_kobo" bigint NOT NULL,
	"pack_fee_kobo" bigint NOT NULL,
	"delivery_fee_kobo" bigint NOT NULL,
	"discount_kobo" bigint DEFAULT 0 NOT NULL,
	"total_kobo" bigint NOT NULL,
	"coupon_id" uuid,
	"assigned_rider_id" uuid,
	"close_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"received_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"out_for_delivery_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"rejected_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"anonymised_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_code_key" UNIQUE("code"),
	CONSTRAINT "orders_code_format_chk" CHECK ("orders"."code" ~ '^ES-[0-9]{6}$'),
	CONSTRAINT "orders_source_chk" CHECK ("orders"."source" in ('web','walk_in_counter')),
	CONSTRAINT "orders_fulfilment_chk" CHECK ("orders"."fulfilment_type" in ('pickup','delivery')),
	CONSTRAINT "orders_status_chk" CHECK ("orders"."status" in ('awaiting_payment','received','preparing','ready','out_for_delivery','completed','cancelled','rejected','expired')),
	CONSTRAINT "orders_web_has_user_chk" CHECK ("orders"."source" <> 'web' or "orders"."user_id" is not null or "orders"."anonymised_at" is not null),
	CONSTRAINT "orders_counter_has_staff_chk" CHECK (("orders"."source" = 'walk_in_counter') = ("orders"."created_by_staff_id" is not null)),
	CONSTRAINT "orders_counter_pickup_chk" CHECK ("orders"."source" <> 'walk_in_counter' or ("orders"."fulfilment_type" = 'pickup' and "orders"."user_id" is null)),
	CONSTRAINT "orders_contact_chk" CHECK ("orders"."anonymised_at" is not null or ("orders"."customer_name" is not null and "orders"."customer_phone" is not null)),
	CONSTRAINT "orders_phone_format_chk" CHECK ("orders"."customer_phone" ~ '^[+]234[789][01][0-9]{8}$'),
	CONSTRAINT "orders_name_len_chk" CHECK ("orders"."customer_name" is null or char_length("orders"."customer_name") between 1 and 101),
	CONSTRAINT "orders_delivery_address_chk" CHECK ("orders"."anonymised_at" is not null or (("orders"."fulfilment_type" = 'delivery') = ("orders"."delivery_street" is not null and "orders"."delivery_area" is not null and "orders"."delivery_state" is not null))),
	CONSTRAINT "orders_pickup_no_address_chk" CHECK ("orders"."fulfilment_type" = 'delivery' or ("orders"."delivery_street" is null and "orders"."delivery_area" is null and "orders"."delivery_state" is null and "orders"."delivery_directions" is null)),
	CONSTRAINT "orders_note_len_chk" CHECK ("orders"."kitchen_note" is null or char_length("orders"."kitchen_note") <= 300),
	CONSTRAINT "orders_amounts_nonneg_chk" CHECK ("orders"."subtotal_kobo" > 0 and "orders"."pack_count" >= 0 and "orders"."pack_unit_fee_kobo" >= 0 and "orders"."pack_fee_kobo" >= 0 and "orders"."delivery_fee_kobo" >= 0 and "orders"."discount_kobo" >= 0 and "orders"."total_kobo" >= 0),
	CONSTRAINT "orders_pack_fee_chk" CHECK ("orders"."pack_fee_kobo" = "orders"."pack_count" * "orders"."pack_unit_fee_kobo"),
	CONSTRAINT "orders_pickup_no_delivery_fee_chk" CHECK ("orders"."fulfilment_type" = 'delivery' or "orders"."delivery_fee_kobo" = 0),
	CONSTRAINT "orders_discount_cap_chk" CHECK ("orders"."discount_kobo" <= "orders"."subtotal_kobo" + "orders"."pack_fee_kobo"),
	CONSTRAINT "orders_total_chk" CHECK ("orders"."total_kobo" = "orders"."subtotal_kobo" + "orders"."pack_fee_kobo" + "orders"."delivery_fee_kobo" - "orders"."discount_kobo"),
	CONSTRAINT "orders_discount_needs_coupon_chk" CHECK ("orders"."anonymised_at" is not null or ("orders"."discount_kobo" = 0) = ("orders"."coupon_id" is null)),
	CONSTRAINT "orders_close_reason_chk" CHECK ("orders"."status" not in ('cancelled','rejected') or "orders"."close_reason" is not null),
	CONSTRAINT "orders_received_at_chk" CHECK ("orders"."status" = 'cancelled' or ("orders"."status" in ('awaiting_payment','expired')) = ("orders"."received_at" is null)),
	CONSTRAINT "orders_accepted_at_chk" CHECK ("orders"."status" not in ('preparing','ready','out_for_delivery','completed') or "orders"."accepted_at" is not null),
	CONSTRAINT "orders_ready_at_chk" CHECK ("orders"."status" not in ('ready','out_for_delivery','completed') or "orders"."ready_at" is not null),
	CONSTRAINT "orders_out_for_delivery_chk" CHECK ("orders"."out_for_delivery_at" is null or "orders"."fulfilment_type" = 'delivery'),
	CONSTRAINT "orders_delivery_completed_chk" CHECK ("orders"."status" <> 'completed' or "orders"."fulfilment_type" = 'pickup' or "orders"."out_for_delivery_at" is not null),
	CONSTRAINT "orders_completed_at_chk" CHECK (("orders"."status" = 'completed') = ("orders"."completed_at" is not null)),
	CONSTRAINT "orders_cancelled_at_chk" CHECK (("orders"."status" = 'cancelled') = ("orders"."cancelled_at" is not null)),
	CONSTRAINT "orders_rejected_at_chk" CHECK (("orders"."status" = 'rejected') = ("orders"."rejected_at" is not null)),
	CONSTRAINT "orders_expired_at_chk" CHECK (("orders"."status" = 'expired') = ("orders"."expired_at" is not null)),
	CONSTRAINT "orders_anonymised_chk" CHECK ("orders"."anonymised_at" is null or ("orders"."user_id" is null and "orders"."customer_name" is null and "orders"."customer_phone" is null and "orders"."delivery_street" is null and "orders"."delivery_directions" is null and "orders"."kitchen_note" is null and "orders"."coupon_id" is null))
);
--> statement-breakpoint
ALTER TABLE "menu_items" ADD COLUMN "needs_pack" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "addresses_one_default_key" ON "addresses" USING btree ("user_id") WHERE "addresses"."is_default";--> statement-breakpoint
CREATE INDEX "addresses_user_idx" ON "addresses" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_user_key" ON "idempotency_keys" USING btree ("user_id","key") WHERE "idempotency_keys"."user_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_staff_key" ON "idempotency_keys" USING btree ("staff_id","key") WHERE "idempotency_keys"."staff_id" is not null;--> statement-breakpoint
CREATE INDEX "idempotency_keys_created_idx" ON "idempotency_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "order_events_order_idx" ON "order_events" USING btree ("order_id","id");--> statement-breakpoint
CREATE INDEX "orders_board_idx" ON "orders" USING btree ("received_at") WHERE "orders"."status" in ('received','preparing','ready','out_for_delivery');--> statement-breakpoint
CREATE INDEX "orders_user_history_idx" ON "orders" USING btree ("user_id","created_at" DESC NULLS LAST) WHERE "orders"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_awaiting_payment_idx" ON "orders" USING btree ("created_at") WHERE "orders"."status" = 'awaiting_payment';--> statement-breakpoint
CREATE INDEX "orders_received_day_idx" ON "orders" USING btree ("received_at") WHERE "orders"."received_at" is not null;