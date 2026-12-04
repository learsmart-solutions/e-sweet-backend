import type { MiddlewareHandler } from 'hono';
import { databaseUrlOf } from '../shared/config';
import { createRequestDb } from '../shared/db';
import type { AppEnv } from './openapi';

/**
 * Gives the request a lazy database handle (c.var.getDb). Routes that never call it open no
 * connection. The client is closed after the response, through waitUntil.
 */
export const database = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const requestDb = createRequestDb(() => databaseUrlOf(c.env));
  c.set('getDb', requestDb.get);
  try {
    await next();
  } finally {
    const closing = requestDb.close();
    if (closing) c.executionCtx.waitUntil(closing);
  }
};
