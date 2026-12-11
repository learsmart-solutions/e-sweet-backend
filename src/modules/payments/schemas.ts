import { z } from '@hono/zod-openapi';
import { ORDER_STATUSES } from '../orders';
import { MANUAL_CHANNELS, PAYMENT_STATUSES } from './tables';

export const PayOrderParam = z.object({
  code: z
    .string()
    .regex(/^ES-[0-9]{6}$/)
    .openapi({ param: { name: 'code', in: 'path' }, example: 'ES-123456' }),
});

export const CheckoutSchema = z
  .object({
    authorizationUrl: z.url().openapi({
      description:
        'Send the customer here to pay. Paystack sends them back to /settings/orders/{code} on the site.',
    }),
    reference: z.string().openapi({ example: 'ESP-0f8e2c1a-1111-4222-8333-444455556666' }),
  })
  .openapi('Checkout');

export const PaymentStateSchema = z
  .object({
    orderStatus: z.enum(ORDER_STATUSES),
    paymentStatus: z
      .enum(PAYMENT_STATUSES)
      .nullable()
      .openapi({ description: 'The latest attempt; null before the customer starts paying.' }),
  })
  .openapi('PaymentState');

export const WebhookAckSchema = z.object({ received: z.literal(true) });

/** Any Paystack webhook, read only after its signature checked out. */
export const PaystackWebhookBody = z.object({ event: z.string().max(100), data: z.unknown() });

/**
 * The fields of a charge.success we read. Anything else in the body (the customer's email, card
 * details) is never read or stored.
 */
export const ChargeSuccessData = z.object({
  reference: z.string().regex(/^[A-Za-z0-9.=-]{1,100}$/),
  amount: z.number().int().nullable().optional(),
  currency: z.string().max(10).nullable().optional(),
});

export const ConfirmManualPaymentBody = z
  .object({
    channel: z.enum(MANUAL_CHANNELS).openapi({
      description:
        'How the money came: a transfer to the business account, a card on the POS, or cash at the window.',
    }),
    amountReceivedKobo: z
      .number()
      .int()
      .positive()
      .max(10_000_000_000)
      .openapi({
        description:
          'In kobo: what the POS or bank app shows arrived, or for cash what the customer handed over. ' +
          'At least the order total and at most ₦10,000 over it. For cash, the order total is recorded ' +
          'and the rest is change.',
        example: 730000,
      }),
    payerName: z.string().trim().min(1).max(100).optional(),
  })
  .openapi('ConfirmManualPaymentRequest');

export const CounterTotalsQuery = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .openapi({
      param: { name: 'date', in: 'query' },
      description: 'A Lagos calendar day.',
      example: '2026-12-11',
    }),
});

const Total = { count: z.number().int(), totalKobo: z.number().int() };
export const CounterTotalsSchema = z
  .object({
    date: z.string(),
    ...Total,
    byChannel: z.array(z.object({ channel: z.string(), ...Total })),
    byStaff: z.array(z.object({ staffId: z.string(), staffName: z.string(), ...Total })),
  })
  .openapi('CounterTotals');
