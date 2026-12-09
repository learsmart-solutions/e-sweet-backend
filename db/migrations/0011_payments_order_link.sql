-- Links payments to orders. Written by hand so the payments module never imports orders'
-- tables.ts; drizzle-kit does not track it. Orders are anonymised, never deleted, so a paid
-- order keeps its payments.
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_fk"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT;
