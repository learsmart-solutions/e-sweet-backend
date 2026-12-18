import { z } from '@hono/zod-openapi';
import { FulfilmentTypeSchema } from '../checkout';
import { DeliveryAddressSchema, ORDER_SOURCES, OrderSchema, OrderStatusSchema } from '../orders';
import { PAYMENT_PROVIDERS } from '../payments';

export const BoardQuery = z.object({
  since: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .openapi({
      param: { name: 'since', in: 'query', required: false },
      description: 'The version from the last answer. Unchanged since then: 304 with no body.',
      example: 42,
    }),
});

/**
 * An order on the staff board. The customer's phone and delivery address are filled in by role
 * (see getBoard in service.ts); otherwise null.
 */
export const BoardOrderSchema = z
  .object({
    code: z.string(),
    callNumber: z.number().int().nullable().openapi({
      description: 'The number called out when it is ready (1, 2, 3… each Lagos day).',
      example: 19,
    }),
    status: OrderStatusSchema,
    source: z.enum(ORDER_SOURCES),
    fulfilmentType: FulfilmentTypeSchema,
    receivedAt: z.iso.datetime().nullable().openapi({ description: 'When it was paid.' }),
    acceptedAt: z.iso.datetime().nullable(),
    readyAt: z.iso.datetime().nullable(),
    outForDeliveryAt: z.iso.datetime().nullable(),
    customerName: z.string().nullable(),
    phone: z
      .string()
      .nullable()
      .openapi({ description: 'Admin, the attendant, and the driver who picked it up.' }),
    address: DeliveryAddressSchema.extend({ directions: z.string().nullable() })
      .nullable()
      .openapi({
        description: 'Delivery orders only: for admin, and for the driver who picked it up.',
      }),
    kitchenNote: z.string().nullable(),
    packCount: z.number().int(),
    items: z.array(
      z.object({
        name: z.string(),
        quantity: z.number().int(),
        note: z.string().nullable().openapi({ description: 'For this plate only.' }),
        options: z
          .array(z.object({ groupLabel: z.string(), name: z.string() }))
          .openapi({ description: 'The plate’s picks, e.g. Protein: Turkey; Sides: Dodo.' }),
      }),
    ),
  })
  .openapi('BoardOrder');
export type BoardOrder = z.infer<typeof BoardOrderSchema>;

export const BoardSchema = z
  .object({
    version: z.number().int().openapi({ description: 'Send it back as `since` on the next poll.' }),
    orders: z.array(BoardOrderSchema).openapi({
      description:
        'Paid orders not yet finished (received, preparing, ready, out for delivery), ' +
        'the longest-paid first; at most 100.',
    }),
  })
  .openapi('KitchenBoard');
export type Board = z.infer<typeof BoardSchema>;

/** Reject and failed delivery must say why (e.g. "Out of rice", "customer unreachable"). */
export const ReasonBody = z
  .object({ reason: z.string().trim().min(1, 'Give a reason.').max(300) })
  .openapi('MoveReasonRequest');

/**
 * A paid order as staff print or show it on a receipt: the order exactly as it was placed and
 * priced (never re-priced), how it was paid, and who served it.
 */
export const ReceiptSchema = OrderSchema.extend({
  source: z.enum(ORDER_SOURCES),
  paidAt: z.iso.datetime().nullable().openapi({
    description: 'When the payment succeeded (else when the order was received).',
  }),
  payment: z
    .object({
      provider: z.enum(PAYMENT_PROVIDERS),
      channel: z
        .string()
        .nullable()
        .openapi({
          description:
            'Paystack’s channel (card, bank_transfer, ussd, …), or at the counter bank_transfer, ' +
            'card or cash.',
          example: 'card',
        }),
      reference: z.string().nullable().openapi({
        description: 'The Paystack reference; null for a counter payment.',
      }),
      cardLast4: z.string().nullable().openapi({
        description: 'Always null for now: card details from Paystack are not stored.',
      }),
      amountReceivedKobo: z
        .number()
        .int()
        .nullable()
        .openapi({
          description:
            'Counter payments: for cash, what the customer handed over (the change is this minus ' +
            'totalKobo); for a transfer or card, what arrived. Null for Paystack.',
        }),
      feesKobo: z
        .number()
        .int()
        .nullable()
        .openapi({
          description:
            'Paystack payments: Paystack’s fee for this payment, kept from the settlement. It is ' +
            'not part of totalKobo: the customer paid totalKobo. Null for a counter payment, or ' +
            'when Paystack named none.',
          example: 22750,
        }),
    })
    .nullable()
    .openapi({ description: 'Null when no payment row is recorded for the order.' }),
  servedBy: z
    .object({ name: z.string() })
    .nullable()
    .openapi({
      description:
        'The staff member who confirmed the counter payment; else who entered the order; else ' +
        'who accepted it into the kitchen. Null for none.',
    }),
}).openapi('Receipt');
export type Receipt = z.infer<typeof ReceiptSchema>;
