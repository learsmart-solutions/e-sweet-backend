import { z } from '@hono/zod-openapi';
import { ORDER_STATUSES } from '../orders';
import { PAYMENT_STATUSES } from './tables';

export const PayOrderParam = z.object({
  code: z
    .string()
    .regex(/^ES-[0-9]{6}$/)
    .openapi({ param: { name: 'code', in: 'path' }, example: 'ES-123456' }),
});

export const CheckoutSchema = z
  .object({
    authorizationUrl: z.url().openapi({
      description: 'Send the customer here to pay. Paystack sends them back to /orders/{code}.',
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
