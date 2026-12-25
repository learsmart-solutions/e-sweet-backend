import { z } from '@hono/zod-openapi';
import { CartLinesSchema, CounterLinesSchema, FulfilmentTypeSchema } from '../checkout';
import { ORDER_STATUSES } from './tables';

export const OrderStatusSchema = z.enum(ORDER_STATUSES).openapi('OrderStatus');

export const DeliveryAddressSchema = z
  .object({
    street: z.string().trim().min(1).max(200),
    area: z.string().trim().min(1).max(100),
    state: z.string().trim().min(1).max(50),
    directions: z.string().trim().max(300).optional(),
  })
  .openapi('DeliveryAddress');

/** The one state we deliver in. */
export const DELIVERY_STATE = 'Ogun';

/**
 * A delivery state as sent by a client: trimmed, any case, and only Ogun (stored as "Ogun").
 * Optional where it is used: the app doesn't ask for a state.
 */
export const DeliveryStateInput = z
  .string()
  .trim()
  .refine((value) => value.toLowerCase() === DELIVERY_STATE.toLowerCase(), {
    message: `We only deliver in ${DELIVERY_STATE}.`,
  })
  .transform(() => DELIVERY_STATE)
  .openapi({
    description: `Only ${DELIVERY_STATE}, in any case; left out, it is ${DELIVERY_STATE}.`,
  });

/**
 * The address POST /orders takes: state defaults to Ogun and nothing else is accepted, and
 * directions may be null, so a saved address (GET /me/addresses) can be sent as it is.
 */
export const OrderAddressBody = DeliveryAddressSchema.extend({
  state: DeliveryStateInput.default(DELIVERY_STATE),
  directions: z.string().trim().max(300).nullish(),
}).openapi('OrderAddress');

/**
 * A new web order. ASAP only (no scheduled time at launch). The address is required for delivery
 * and refused for pickup. The phone defaults to the profile's. Prices and totals are never read
 * from the client.
 */
export const CreateOrderBody = z
  .object({
    fulfilmentType: FulfilmentTypeSchema,
    items: CartLinesSchema,
    address: OrderAddressBody.optional(),
    phone: z.string().max(20).optional().openapi({
      description: 'Nigerian number for this order; defaults to the profile phone.',
    }),
    kitchenNote: z.string().trim().max(300).optional(),
  })
  .openapi('CreateOrderRequest');
export type CreateOrderInput = z.infer<typeof CreateOrderBody>;

export const IdempotencyKeyHeader = z.object({
  'idempotency-key': z.uuid().openapi({
    param: { name: 'idempotency-key', in: 'header', required: true },
    description:
      'A new UUID per order the customer means to place; reuse it when retrying the same request.',
  }),
});

export const OrderCodeParam = z.object({
  code: z
    .string()
    .regex(/^ES-[0-9]{6}$/)
    .openapi({ param: { name: 'code', in: 'path' }, example: 'ES-123456' }),
});

export const OrderItemSchema = z.object({
  menuItemId: z.uuid(),
  name: z.string(),
  unitPriceKobo: z
    .number()
    .int()
    .openapi({ description: 'One plate as placed: the dish plus its picks.' }),
  quantity: z.number().int(),
  lineTotalKobo: z.number().int(),
  note: z.string().nullable().openapi({ description: "The customer's note for this plate." }),
  options: z
    .array(
      z.object({
        id: z.uuid().openapi({
          description:
            "The option's id, to put the same plate back in the bag. For a custom plate's " +
            '"Portion" or a counter order\'s "Extra portion", the dish\'s menu item id.',
        }),
        groupLabel: z.string(),
        name: z.string(),
        priceKobo: z.number().int(),
      }),
    )
    .openapi({
      description:
        'The picks as they were when the order was placed, in the menu’s order. Empty for orders without picks.',
    }),
});

/** An order as its customer sees it. Amounts are those it was placed with, in kobo. */
/**
 * A walk-in order entered at the counter: pickup only, ASAP. Name and phone are optional. Prices
 * and totals are never read from the client.
 */
export const CreateCounterOrderBody = z
  .object({
    items: CounterLinesSchema,
    customerName: z.string().trim().min(1).max(101).optional(),
    phone: z.string().max(20).optional().openapi({ description: 'Nigerian number, if given.' }),
    kitchenNote: z.string().trim().max(300).optional(),
  })
  .openapi('CreateCounterOrderRequest');
export type CreateCounterOrderInput = z.infer<typeof CreateCounterOrderBody>;

export const CancelOrderBody = z
  .object({ reason: z.string().trim().min(1).max(300) })
  .openapi('CancelOrderRequest');

export const OrderSchema = z
  .object({
    code: z.string(),
    callNumber: z.number().int().nullable().openapi({
      description: 'Called out when the food is ready (1, 2, 3… each day); null until paid.',
      example: 19,
    }),
    status: OrderStatusSchema,
    fulfilmentType: FulfilmentTypeSchema,
    scheduledFor: z.iso.datetime().nullable(),
    placedAt: z.iso.datetime(),
    customerName: z.string(),
    phone: z.string(),
    address: DeliveryAddressSchema.extend({ directions: z.string().nullable() }).nullable(),
    kitchenNote: z.string().nullable(),
    items: z.array(OrderItemSchema),
    subtotalKobo: z.number().int(),
    packCount: z.number().int(),
    packUnitFeeKobo: z.number().int(),
    packFeeKobo: z.number().int(),
    deliveryFeeKobo: z.number().int(),
    discountKobo: z.number().int(),
    totalKobo: z.number().int(),
    history: z
      .array(z.object({ status: OrderStatusSchema, at: z.iso.datetime() }))
      .openapi({ description: 'Every status the order has had, oldest first.' }),
    message: z
      .string()
      .nullable()
      .openapi({
        description:
          'A fixed message to show the customer when a paid order was rejected or cancelled (the ' +
          'staff’s own reason is never shown); null otherwise.',
        example: "Your order couldn't be made. We'll refund you.",
      }),
  })
  .openapi('Order');
export type OrderView = z.infer<typeof OrderSchema>;

export const OrderSummarySchema = z
  .object({
    code: z.string(),
    callNumber: z.number().int().nullable().openapi({
      description: 'Called out when the food is ready (1, 2, 3… each day); null until paid.',
      example: 19,
    }),
    status: OrderStatusSchema,
    fulfilmentType: FulfilmentTypeSchema,
    placedAt: z.iso.datetime(),
    itemCount: z.number().int(),
    totalKobo: z.number().int(),
  })
  .openapi('OrderSummary');

export const OrderListSchema = z
  .object({ orders: z.array(OrderSummarySchema) })
  .openapi('OrderList', { description: 'The customer’s 50 most recent orders, newest first.' });
export type OrderList = z.infer<typeof OrderListSchema>;
