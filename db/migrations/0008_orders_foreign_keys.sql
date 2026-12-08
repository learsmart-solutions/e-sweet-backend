-- Links from the orders and accounts tables to other modules' tables. Written by hand so no
-- module imports another module's tables.ts; drizzle-kit does not track these.
ALTER TABLE "addresses" ADD CONSTRAINT "addresses_user_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_created_by_staff_id_fk"
  FOREIGN KEY ("created_by_staff_id") REFERENCES "staff_users"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_assigned_rider_id_fk"
  FOREIGN KEY ("assigned_rider_id") REFERENCES "staff_users"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_menu_item_id_fk"
  FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_actor_id_fk"
  FOREIGN KEY ("actor_id") REFERENCES "staff_users"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_user_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_staff_id_fk"
  FOREIGN KEY ("staff_id") REFERENCES "staff_users"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- The order feed has exactly one row; every status change increments it.
INSERT INTO "order_feed" ("id", "version") VALUES (1, 0) ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- order_events records who moved an order and when: rows are never changed or removed.
-- TRUNCATE is not blocked (unlike audit_log): only the table owner can run it, and the test
-- suites clear customers with TRUNCATE ... CASCADE, which reaches this table.
CREATE FUNCTION order_events_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'order_events is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_events_no_update_delete
  BEFORE UPDATE OR DELETE ON order_events
  FOR EACH ROW EXECUTE FUNCTION order_events_refuse_change();
