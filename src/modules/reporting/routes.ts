import { createRoute } from '@hono/zod-openapi';
import { createRouter, errorResponse } from '../../http/openapi';
import { noStore, requireRole, requireStaff } from '../identity';
import { DailyReportQuery, DailyReportSchema } from './schemas';
import { dailyReport } from './service';

const dailyReportRoute = createRoute({
  method: 'get',
  path: '/reports/daily',
  tags: ['Admin'],
  summary: 'The owner’s totals for one Lagos day: orders, revenue and refunds',
  description:
    'Orders count on the day they were paid. Orders rejected or cancelled after payment are ' +
    'counted only under refunds, not in orders, revenue or the breakdowns. Payments flagged for ' +
    'support (paid after expiry or after the order closed) are emailed to support and not counted.',
  security: [{ staffSession: [] }],
  middleware: [noStore(), requireStaff(), requireRole('admin')] as const,
  request: { query: DailyReportQuery },
  responses: {
    200: {
      description: 'The day’s totals.',
      content: { 'application/json': { schema: DailyReportSchema } },
    },
    401: errorResponse('UNAUTHENTICATED: no staff session.'),
    403: errorResponse('FORBIDDEN: not an admin.'),
    422: errorResponse('VALIDATION_ERROR (field date).'),
  },
});

/** Admin reports, under /api/admin. */
export const adminReportRoutes = () => {
  const routes = createRouter();
  routes.openapi(dailyReportRoute, async (c) =>
    c.json(await dailyReport(await c.var.getDb(), c.req.valid('query').date), 200),
  );
  return routes;
};
