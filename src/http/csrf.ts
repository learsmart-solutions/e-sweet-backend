import type { MiddlewareHandler } from 'hono';
import { allowedOriginsOf } from '../shared/config';
import { AppError } from '../shared/errors';
import type { AppEnv } from './openapi';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuses a state-changing request (POST, PUT, PATCH, DELETE) unless it carries an Origin that is
 * exactly one of ALLOWED_ORIGINS (the site and its stable preview aliases), and Sec-Fetch-Site,
 * when sent, is same-origin. A missing Origin is refused: every browser we support sends it on
 * these methods, so its absence means the request did not come from our pages. A missing or
 * malformed ALLOWED_ORIGINS throws a ConfigError, so writes fail closed.
 * Mount it per router, never globally: server-to-server callers such as the Paystack webhook send
 * no Origin and are authenticated by signature instead.
 */
export const csrf = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (UNSAFE.has(c.req.method)) {
    const allowed = allowedOriginsOf(c.env);
    const origin = c.req.header('Origin');
    const site = c.req.header('Sec-Fetch-Site');
    const originOk = origin !== undefined && allowed.includes(origin);
    const siteOk = site === undefined || site === 'same-origin';
    if (!originOk || !siteOk) throw new AppError('FORBIDDEN');
  }
  await next();
};
