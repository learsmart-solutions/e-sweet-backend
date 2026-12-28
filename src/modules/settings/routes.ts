import { createRoute } from '@hono/zod-openapi';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { adminOnly, staffActor } from '../identity';
import { systemClock } from '../../shared/time';
import { AdminStoreSettingsSchema, StorePatchBody, StoreSchema } from './schemas';
import { getStore, getStoreSettingsForAdmin, updateStoreSettings } from './service';

const storeRoute = createRoute({
  method: 'get',
  path: '/store',
  tags: ['Store'],
  summary: 'Is the store open, paused, fees, today’s hours and the custom plate photo (public)',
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

// ---- Admin (under /api/admin) ----

const adminStoreRouteDefs = (() => {
  const base = {
    tags: ['Admin: store'],
    security: [{ staffSession: [] }],
    middleware: adminOnly(),
  };
  const settings = {
    content: { 'application/json': { schema: AdminStoreSettingsSchema } },
  };
  const errors = {
    401: errorResponse('UNAUTHENTICATED: no staff session.'),
    403: errorResponse('FORBIDDEN: not an admin, or not sent from our own origin.'),
  };
  return {
    get: createRoute({
      ...base,
      method: 'get',
      path: '/store',
      summary: 'Store settings as staff edit them',
      responses: { 200: { description: 'The settings.', ...settings }, ...errors },
    }),
    patch: createRoute({
      ...base,
      method: 'patch',
      path: '/store',
      summary: 'Pause ordering, or change fees, the opening hours or the custom plate photo',
      request: { body: jsonBody(StorePatchBody) },
      responses: {
        200: { description: 'Changed. The public /store reflects it at once.', ...settings },
        ...errors,
        422: errorResponse('VALIDATION_ERROR: the field that failed is in error.field.'),
      },
    }),
  };
})();

/** Admin store controls, under /api/admin. */
export const adminStoreRoutes = () => {
  const routes = createRouter();
  const r = adminStoreRouteDefs;
  routes.openapi(r.get, async (c) =>
    c.json(await getStoreSettingsForAdmin(await c.var.getDb()), 200),
  );
  routes.openapi(r.patch, async (c) => {
    const settings = await updateStoreSettings(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('json'),
      {
        requestId: c.var.requestId,
      },
    );
    return c.json(settings, 200);
  });
  return routes;
};
