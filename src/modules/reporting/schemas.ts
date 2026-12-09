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
    orders: z.number().int().openapi({ description: 'Orders paid that day (Lagos time).' }),
    revenueKobo: z.number().int().openapi({
      description: 'Their totals, less orders rejected or cancelled after payment.',
    }),
    refunds: z
      .object({ count: z.number().int(), totalKobo: z.number().int() })
      .openapi({ description: 'Paid orders later rejected or cancelled: money to give back.' }),
    byFulfilment: z.array(z.object({ fulfilmentType: z.string(), ...Line })),
    bySource: z.array(z.object({ source: z.string(), ...Line })),
    byPaymentChannel: z.array(z.object({ provider: z.string(), channel: z.string(), ...Line })),
  })
  .openapi('DailyReport');
export type DailyReport = z.infer<typeof DailyReportSchema>;
