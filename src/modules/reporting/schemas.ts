import { z } from '@hono/zod-openapi';

export const DailyReportQuery = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .openapi({
      param: { name: 'date', in: 'query' },
      description: 'A Lagos calendar day.',
      example: '2026-12-11',
    }),
});

const Line = { count: z.number().int(), revenueKobo: z.number().int() };

export const DailyReportSchema = z
  .object({
    date: z.string(),
    orders: z.number().int().openapi({
      description:
        'Orders paid that day (Lagos time) and kept: orders later rejected or cancelled are only in refunds.',
    }),
    revenueKobo: z.number().int().openapi({
      description: 'The kept orders’ totals: subtotal + pack fees + delivery fees − discounts.',
    }),
    subtotalKobo: z
      .number()
      .int()
      .openapi({ description: 'Food and drink sales of the kept orders.' }),
    packFeeKobo: z.number().int().openapi({ description: 'Pack fees of the kept orders.' }),
    deliveryFeeKobo: z.number().int().openapi({ description: 'Delivery fees of the kept orders.' }),
    discountKobo: z.number().int().openapi({ description: 'Discounts given on the kept orders.' }),
    refunds: z.object({ count: z.number().int(), totalKobo: z.number().int() }).openapi({
      description:
        'Paid orders later rejected or cancelled (their order totals). Paystack payments flagged ' +
        'for support (paid after expiry or after the order closed) go to support by email and are ' +
        'not counted here.',
    }),
    byFulfilment: z
      .array(z.object({ fulfilmentType: z.string(), ...Line }))
      .openapi({ description: 'Kept orders; largest revenue first, ties by name.' }),
    bySource: z
      .array(z.object({ source: z.string(), ...Line }))
      .openapi({ description: 'Kept orders; largest revenue first, ties by name.' }),
    byPaymentChannel: z
      .array(
        z.object({
          provider: z.string(),
          channel: z.string(),
          ...Line,
          receivedKobo: z
            .number()
            .int()
            .openapi({
              description:
                'Money that arrived on this channel, refunded orders and overpayments included. For ' +
                'manual (counter) payments it adds up to /counter/totals for the day.',
            }),
        }),
      )
      .openapi({
        description:
          'count and revenueKobo cover kept orders; largest revenue first, ties by name.',
      }),
    unsentAlerts: z
      .number()
      .int()
      .openapi({
        description:
          'Support alerts (money needing attention) that failed to send or are still waiting, right ' +
          'now rather than for the day. Above 0 means someone should check the support inbox setup.',
      }),
  })
  .openapi('DailyReport');
export type DailyReport = z.infer<typeof DailyReportSchema>;
