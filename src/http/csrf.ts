import type { MiddlewareHandler } from 'hono';
import { AppError } from '../shared/errors';
import type { AppEnv } from './openapi';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuses a state-changing request (POST, PUT, PATCH, DELETE) unless the browser says it came
 * from our own origin (OWASP CSRF cheat sheet: Fetch Metadata with its required Origin check):
 * - Origin must be sent and equal this request's own origin. Every browser we support sends it on
 *   these methods, so a missing Origin (or "null") means the request did not come from our pages;
 * - Sec-Fetch-Site, when sent, must be same-origin.
 *
 * The expected origin is the request URL's, not a configured list: the API is a Worker route under
 * /api on the site's own domain, so the URL the Worker sees is the one the browser used (OWASP:
 * "if your application server is directly accessed by its users, then using the origin in the URL
 * is fine"). A list would add nothing while Sec-Fetch-Site must be same-origin, and a missing
 * value would break every write. If a proxy ever sits in front, this fails closed (403).
 *
 * Not Hono's built-in csrf(): it lets a request through when either check passes, and it skips
 * JSON bodies, which is all this API takes.
 *
 * Mount it per router, never globally: server-to-server callers such as the Paystack webhook send
 * no Origin and are authenticated by signature instead.
 */
export const csrf = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (UNSAFE.has(c.req.method)) {
    const origin = c.req.header('Origin');
    const site = c.req.header('Sec-Fetch-Site');
    const originOk = origin !== undefined && origin === new URL(c.req.url).origin;
    const siteOk = site === undefined || site === 'same-origin';
    if (!originOk || !siteOk) throw new AppError('FORBIDDEN');
  }
  await next();
};
