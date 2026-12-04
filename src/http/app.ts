import type { OpenAPIHono } from '@hono/zod-openapi';
import { database } from './db';
import { notFound, onError } from './errorHandler';
import { createRouter, docsRoutes, type AppEnv } from './openapi';
import { requestId } from './requestId';

/**
 * The app with its shared plumbing: request id and access log, lazy database handle, error
 * shape, 404s, and the API docs. `mount` adds the routes under /api.
 */
export const createApp = (mount: (api: OpenAPIHono<AppEnv>) => void) => {
  const app = createRouter();

  // Runs for every request, matched or not; requestId first so every response carries the id.
  app.use('*', requestId());
  app.use('*', database());
  app.onError(onError);
  app.notFound(notFound);

  // Everything is served under /api so the API can share the website's domain.
  const api = createRouter();
  mount(api);
  api.route(
    '/',
    docsRoutes(() => app),
  );
  app.route('/api', api);

  return app;
};
