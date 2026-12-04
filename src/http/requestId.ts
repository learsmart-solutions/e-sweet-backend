import type { MiddlewareHandler } from 'hono';
import { logger } from '../shared/logger';
import { handleError } from './errorHandler';
import type { AppEnv } from './openapi';

/** Stands in for a non-Error value (`throw "x"`) so it is handled like any other failure. */
export class NonErrorThrown extends Error {
  override readonly name = 'NonErrorThrown';
  constructor() {
    super('A non-Error value was thrown.');
  }
}

/**
 * The outermost middleware. Gives every request our own id (a client's X-Request-Id is ignored),
 * sends it back as X-Request-Id, and writes one access-log line with no personal data.
 */
export const requestId = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const id = crypto.randomUUID();
  const started = Date.now();
  c.set('requestId', id);
  // Set before the handler runs so it is on every response, error responses included.
  c.header('X-Request-Id', id);

  try {
    await next();
  } catch (error) {
    // Hono hands only Error instances to onError and rethrows anything else; answer it here.
    c.res = handleError(error instanceof Error ? error : new NonErrorThrown(), c);
  }

  logger.info({
    event: 'request',
    requestId: id,
    method: c.req.method,
    route: c.req.routePath,
    status: c.res.status,
    durationMs: Date.now() - started,
  });
};
