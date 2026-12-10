-- Read-only view for the reporting module: every order that was paid (reached received), with the
-- payment that paid it. Reporting reads this view and never the orders or payments tables.
CREATE VIEW "report_paid_orders" AS
SELECT
  o.id AS order_id,
  o.source,
  o.fulfilment_type,
  o.status,
  o.subtotal_kobo,
  o.pack_fee_kobo,
  o.delivery_fee_kobo,
  o.discount_kobo,
  o.total_kobo,
  o.received_at,
  p.provider AS payment_provider,
  p.channel AS payment_channel,
  p.amount_kobo AS payment_amount_kobo
FROM orders o
LEFT JOIN LATERAL (
  SELECT provider, channel, amount_kobo FROM payments
  WHERE payments.order_id = o.id AND payments.status = 'succeeded'
  ORDER BY paid_at
  LIMIT 1
) p ON true
WHERE o.received_at IS NOT NULL;
