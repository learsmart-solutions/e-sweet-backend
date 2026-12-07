import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../http/openapi';
import { authSecretOf } from '../../shared/config';
import { AppError } from '../../shared/errors';
import { authenticate, type AuthContext, type Staff } from './service';
import type { StaffRole } from './tables';

declare module 'hono' {
  interface ContextVariableMap {
    /** The signed-in staff member; set by requireStaff, never by the client. */
    staff?: Staff;
  }
}

/** The request's database, the auth secret and our own origin, for identity's auth calls. */
export const staffAuthContext = async (c: Context<AppEnv>): Promise<AuthContext> => ({
  db: await c.var.getDb(),
  secret: authSecretOf(c.env),
  baseURL: new URL(c.req.url).origin,
});

/** Loads the signed-in staff member from the session cookie into c.var.staff, or 401. */
export const requireStaff = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const staff = await authenticate(await staffAuthContext(c), c.req.raw.headers);
  if (!staff) throw new AppError('UNAUTHENTICATED');
  c.set('staff', staff);
  await next();
};

/** 403 unless c.var.staff has one of the roles; 401 if there is no staff member at all. */
export const requireRole =
  (...roles: [StaffRole, ...StaffRole[]]): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const staff = c.get('staff');
    if (!staff) throw new AppError('UNAUTHENTICATED');
    if (!(roles as readonly string[]).includes(staff.role)) throw new AppError('FORBIDDEN');
    await next();
  };
