import { z } from '@hono/zod-openapi';
import { FulfilmentTypeSchema } from '../checkout';
import { DeliveryAddressSchema, ORDER_SOURCES, OrderStatusSchema } from '../orders';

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
    items: z.array(z.object({ name: z.string(), quantity: z.number().int() })),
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
