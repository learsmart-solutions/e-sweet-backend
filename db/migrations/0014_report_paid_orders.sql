-- Read-only view for the reporting module: every order that was paid (reached received), with the
-- payment that paid it. Reporting reads this view and never the orders or payments tables.
CREATE VIEW "report_paid_orders" AS
SELECT
  o.id AS order_id,
  o.source,
  o.fulfilment_type,
  o.status,
  o.total_kobo,
  o.received_at,
  p.provider AS payment_provider,
  p.channel AS payment_channel
FROM orders o
LEFT JOIN LATERAL (
  SELECT provider, channel FROM payments
  WHERE payments.order_id = o.id AND payments.status = 'succeeded'
  ORDER BY paid_at
  LIMIT 1
) p ON true
WHERE o.received_at IS NOT NULL;
