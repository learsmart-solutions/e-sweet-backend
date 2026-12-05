import { createRoute } from '@hono/zod-openapi';
import { createRouter, errorResponse } from '../../http/openapi';
import { systemClock } from '../../shared/time';
import { StoreSchema } from './schemas';
import { getStore } from './service';

const storeRoute = createRoute({
  method: 'get',
  path: '/store',
  tags: ['Store'],
  summary: 'Is the store open, paused, fees and today’s hours (public)',
  description: 'Never cached: do not cache this response.',
  responses: {
    200: { description: 'Store status.', content: { 'application/json': { schema: StoreSchema } } },
    500: errorResponse('Server error, including settings not set up.'),
  },
});

export const storeRoutes = () => {
  const routes = createRouter();
  routes.openapi(storeRoute, async (c) => {
    const store = await getStore(await c.var.getDb(), systemClock);
    c.header('Cache-Control', 'no-store');
    return c.json(store, 200);
  });
  return routes;
};
