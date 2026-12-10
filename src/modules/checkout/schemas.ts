import { z } from '@hono/zod-openapi';

export const FulfilmentTypeSchema = z
  .enum(['pickup', 'delivery'])
  .openapi({ description: 'Pickup at the kitchen, or delivery by our drivers.' });

export const CartLineSchema = z.object({
  menuItemId: z.uuid(),
  quantity: z.number().int().min(1).max(50),
});

/** At most 30 different items; each item at most once (send a bigger quantity instead). */
export const CartLinesSchema = z
  .array(CartLineSchema)
  .min(1)
  .max(30)
  .refine((lines) => new Set(lines.map((l) => l.menuItemId)).size === lines.length, {
    message: 'Each item may appear only once; use quantity instead.',
  });

/**
 * What the bag holds. Prices, fees and totals are never read from the client: any such field
 * sent here is ignored, and the server prices the bag from its own menu and settings.
 */
export const QuoteBody = z
  .object({ fulfilmentType: FulfilmentTypeSchema, items: CartLinesSchema })
  .openapi('QuoteRequest');
export type QuoteInput = z.infer<typeof QuoteBody>;

export const QuoteLineSchema = z.object({
  menuItemId: z.uuid(),
  name: z.string(),
  unitPriceKobo: z.number().int(),
  quantity: z.number().int(),
  lineTotalKobo: z.number().int(),
  needsPack: z.boolean(),
});

/** Every amount in kobo (₦1,500 = 150000). total = subtotal + packFee + deliveryFee - discount. */
export const QuoteSchema = z
  .object({
    fulfilmentType: FulfilmentTypeSchema,
    lines: z.array(QuoteLineSchema),
    subtotalKobo: z.number().int(),
    packCount: z.number().int(),
    packUnitFeeKobo: z.number().int(),
    packFeeKobo: z.number().int(),
    deliveryFeeKobo: z.number().int(),
    discountKobo: z.number().int(),
    totalKobo: z.number().int(),
  })
  .openapi('Quote');
export type Quote = z.infer<typeof QuoteSchema>;
