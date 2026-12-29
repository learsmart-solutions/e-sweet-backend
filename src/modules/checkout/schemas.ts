import { z } from '@hono/zod-openapi';

export const FulfilmentTypeSchema = z
  .enum(['pickup', 'delivery'])
  .openapi({ description: 'Pickup at the kitchen, or delivery by our drivers.' });

export const CartLineSchema = z.object({
  menuItemId: z.uuid(),
  quantity: z.number().int().min(1).max(50),
  optionIds: z
    .array(z.uuid())
    .max(10)
    .nullish()
    .openapi({
      description:
        "Picked options (from the dish's optionGroups), checked against each group's min and max. " +
        'An id sent twice is two portions of it (2× Chicken): each portion is charged and counts ' +
        "toward its group's max. Left out, null or [] all mean no picks.",
    }),
  portionIds: z
    .array(z.uuid())
    .max(10)
    .nullish()
    .openapi({
      description:
        'Makes the line a custom plate: the dishes on it as menu item ids, one entry per portion ' +
        '(an id sent twice is two portions). Only dishes with customPlate true, each at its ' +
        'extraPortionPriceKobo. menuItemId must be one of them; its own price is not charged. ' +
        'optionIds may come from any of the dishes. The line comes back named "Custom plate", ' +
        'with the portions in options under groupLabel "Portion". One pack per plate. [] is a ' +
        'custom plate with no dish on it, only picks (just protein, or sides): menuItemId is then ' +
        'any dish with customPlate true whose groups offer them, and is not charged; at least one ' +
        "pick is needed, and each group's max applies but not its min. Left out or null: an " +
        'ordinary line.',
    }),
  note: z.string().trim().max(140).nullish().openapi({
    description:
      'For the kitchen, about this plate only (e.g. "Less pepper"). Left out, null or blank: none.',
  }),
});

/**
 * At most 30 lines. A dish may be on several lines: each plate with its own picks is its own
 * line, and identical plates can share one line with a bigger quantity.
 */
export const CartLinesSchema = z.array(CartLineSchema).min(1).max(30);

/**
 * A line entered at the counter: a cart line, plus what only staff can say. Web orders don't take
 * these fields, so a customer can't drop their own pack charge.
 */
export const CounterLineSchema = CartLineSchema.extend({
  ownPack: z
    .boolean()
    .nullish()
    .openapi({
      description:
        'True when the customer brought their own pack: no pack is counted or charged for this ' +
        'line. Left out, null or false: packs as usual.',
    }),
  extraPortionIds: z
    .array(z.uuid())
    .max(10)
    .nullish()
    .openapi({
      description:
        'Other dishes served on this plate (jollof rice with a portion of spaghetti), as menu item ' +
        "ids. Each is charged at that dish's extra portion price (its own price if none is set) and adds no pack; an id sent twice is two " +
        'portions. They come back in options, with groupLabel "Extra portion".',
    }),
});
export type CounterLine = z.infer<typeof CounterLineSchema>;

export const CounterLinesSchema = z.array(CounterLineSchema).min(1).max(30);

/**
 * What the bag holds. Prices, fees and totals are never read from the client: any such field
 * sent here is ignored, and the server prices the bag from its own menu and settings.
 */
export const QuoteBody = z
  .object({ fulfilmentType: FulfilmentTypeSchema, items: CartLinesSchema })
  .openapi('QuoteRequest');
/** A bag to price: a customer's, or one entered at the counter. */
export type QuoteInput = Omit<z.infer<typeof QuoteBody>, 'items'> & { items: CounterLine[] };

export const QuoteLineOptionSchema = z.object({
  id: z.uuid(),
  groupLabel: z.string(),
  name: z.string(),
  priceKobo: z.number().int(),
});

export const QuoteLineSchema = z.object({
  menuItemId: z.uuid(),
  name: z.string(),
  basePriceKobo: z.number().int().openapi({
    description: "The dish's own price; 0 for a custom plate (its portions are options).",
  }),
  options: z.array(QuoteLineOptionSchema).openapi({
    description: 'The picks, in the order the menu lists them.',
  }),
  note: z.string().nullable(),
  unitPriceKobo: z.number().int().openapi({ description: 'One plate: the dish plus its picks.' }),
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
