import type { MiddlewareHandler } from 'hono';
import { AppError } from '../shared/errors';
import type { AppEnv } from './openapi';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuses a state-changing request (POST, PUT, PATCH, DELETE) unless the browser says it came
 * from our own origin (OWASP's Fetch Metadata pattern with its required Origin fallback):
 * - Sec-Fetch-Site, when sent, must be same-origin;
 * - Origin, when sent, must equal this request's own origin;
 * - at least one of them must be present. Neither (or Origin: null) is refused: fail closed.
 * Mount it per router, never globally: server-to-server callers such as the Paystack webhook send
 * neither header and are authenticated by signature instead.
 */
export const csrf = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (UNSAFE.has(c.req.method)) {
    const site = c.req.header('Sec-Fetch-Site');
    const origin = c.req.header('Origin');
    const siteOk = site === undefined || site === 'same-origin';
    const originOk =
      origin === undefined ? site === 'same-origin' : origin === new URL(c.req.url).origin;
    if (!siteOk || !originOk) throw new AppError('FORBIDDEN');
  }
  await next();
};
