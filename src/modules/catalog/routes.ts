import { createRoute } from '@hono/zod-openapi';
import { createRouter, errorResponse } from '../../http/openapi';
import { systemClock } from '../../shared/time';
import { MenuSchema } from './schemas';
import { getMenu } from './service';

const menuRoute = createRoute({
  method: 'get',
  path: '/menu',
  tags: ['Menu'],
  summary: 'The menu: categories with their items (public)',
  description:
    'Archived items are hidden. Sold-out and paused state is never cached: do not cache this response.',
  responses: {
    200: { description: 'The menu.', content: { 'application/json': { schema: MenuSchema } } },
    500: errorResponse('Server error.'),
  },
});

export const menuRoutes = () => {
  const routes = createRouter();
  routes.openapi(menuRoute, async (c) => {
    const menu = await getMenu(await c.var.getDb(), systemClock);
    c.header('Cache-Control', 'no-store');
    return c.json(menu, 200);
  });
  return routes;
};
