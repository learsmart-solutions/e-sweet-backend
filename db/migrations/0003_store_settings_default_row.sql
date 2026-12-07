-- The single store_settings row, so every environment (production included) has one. It starts
-- paused and closed every day with no fees; staff open the store from the app. Never overwrites
-- an existing row. Keep the hours in step with CLOSED_ALL_WEEK in src/modules/settings/schemas.ts.
INSERT INTO "store_settings" ("id", "ordering_paused", "pack_unit_fee_kobo", "delivery_fee_kobo", "opening_hours")
VALUES (1, true, 0, 0, '{"sun":null,"mon":null,"tue":null,"wed":null,"thu":null,"fri":null,"sat":null}'::jsonb)
ON CONFLICT ("id") DO NOTHING;
