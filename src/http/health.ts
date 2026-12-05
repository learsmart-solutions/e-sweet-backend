import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import { appEnvOf, type AppEnvName } from '../shared/config';
import { AppError, errorFacts } from '../shared/errors';
import { logger } from '../shared/logger';
import { createRouter, errorResponse } from './openapi';

// The database check runs only where a stray call can't affect real customers. Production and
// preview answer 404; a missing or unknown APP_ENV is a configuration error (500). Fail closed.
const DB_CHECK_ENVIRONMENTS: ReadonlySet<AppEnvName> = new Set(['local', 'staging']);

const StatusOk = z.object({ status: z.literal('ok') }).openapi('HealthOk');
const StatusNotOk = z.object({ status: z.literal('not ok') }).openapi('HealthNotOk');

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['Health'],
  summary: 'The Worker is up (no database call)',
  responses: {
    200: { description: 'Up.', content: { 'application/json': { schema: StatusOk } } },
  },
});

const healthDbRoute = createRoute({
  method: 'get',
  path: '/health/db',
  tags: ['Health'],
  summary: 'The database answers SELECT 1 (local and staging only)',
  responses: {
    200: {
      description: 'The database answered.',
      content: { 'application/json': { schema: StatusOk } },
    },
    404: errorResponse('Not served in this environment.'),
    500: errorResponse('Server error, including missing configuration.'),
    503: {
      description: 'The database did not answer. Details are in the logs, never the response.',
      content: { 'application/json': { schema: StatusNotOk } },
    },
  },
});

export const healthRoutes = () => {
  const routes = createRouter();

  routes.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  routes.openapi(healthDbRoute, async (c) => {
    if (!DB_CHECK_ENVIRONMENTS.has(appEnvOf(c.env))) throw new AppError('NOT_FOUND');

    try {
      const db = await c.var.getDb();
      await db.execute(sql`select 1`);
      return c.json({ status: 'ok' as const }, 200);
    } catch (error) {
      // Only the error's class name and code: its message can hold the host or user name.
      const { errorName, driverCode } = errorFacts(error);
      logger.error({
        event: 'health_db_failed',
        requestId: c.var.requestId,
        errorName,
        driverCode,
      });
      return c.json({ status: 'not ok' as const }, 503);
    }
  });

  return routes;
};
