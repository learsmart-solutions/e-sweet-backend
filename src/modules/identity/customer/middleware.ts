import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../../http/openapi';
import { authSecretOf, requirePhoneVerifiedOf } from '../../../shared/config';
import { AppError } from '../../../shared/errors';
import { authenticateCustomer, type Customer, type CustomerContext } from './service';
import { profileStatus } from './profile';

declare module 'hono' {
  interface ContextVariableMap {
    /** The signed-in customer; set by requireCustomer, never by the client. */
    customer?: Customer;
    /** The id of the session this request came with; set by requireCustomer. */
    customerSessionId?: string;
  }
}

/** The request's database, the auth secret, our origin and the profile rules. */
export const customerContext = async (c: Context<AppEnv>): Promise<CustomerContext> => ({
  db: await c.var.getDb(),
  secret: authSecretOf(c.env),
  baseURL: new URL(c.req.url).origin,
  rules: { requirePhoneVerified: requirePhoneVerifiedOf(c.env) },
});

/** Loads the signed-in customer from the session cookie into c.var.customer, or 401. */
export const requireCustomer = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const result = await authenticateCustomer(await customerContext(c), c.req.raw.headers);
  if (!result) throw new AppError('UNAUTHENTICATED');
  c.set('customer', result.customer);
  c.set('customerSessionId', result.sessionId);
  await next();
  // A session used after a day was renewed: send the refreshed cookie.
  for (const cookie of result.setCookies) c.header('Set-Cookie', cookie, { append: true });
};

/**
 * PROFILE_INCOMPLETE unless the profile is complete: both names and a phone, and the phone
 * verified too while REQUIRE_PHONE_VERIFIED is on. For checkout and addresses; runs after
 * requireCustomer (401 without a customer).
 */
export const requireCompleteProfile = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const customer = c.get('customer');
  if (!customer) throw new AppError('UNAUTHENTICATED');
  const status = profileStatus(customer, { requirePhoneVerified: requirePhoneVerifiedOf(c.env) });
  if (!status.complete) throw new AppError('PROFILE_INCOMPLETE');
  await next();
};
