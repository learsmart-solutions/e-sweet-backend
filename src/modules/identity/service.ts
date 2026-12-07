import type { z } from '@hono/zod-openapi';
import { isAPIError } from 'better-auth/api';
import { record } from '../audit';
import type { Db } from '../../shared/db';
import { AppError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { withTx } from '../../shared/tx';
import { createStaffAuth } from './auth';
import { hashPassword } from './password';
import {
  SIGN_IN_LIMITS,
  countSignInAttempt,
  deleteExpiredSignInWindows,
  deleteSession,
  forgiveSignIn,
  insertStaffWithPassword,
  sessionActivity,
  touchSession,
} from './repo';
import { emailSchema, passwordSchema } from './schemas';
import type { StaffRole } from './tables';
import { rateLimitNetwork } from './network';
import { deriveSecret, keyedHash } from './tokens';

export type Staff = { id: string; name: string; email: string; role: StaffRole };

/** What every staff auth call needs: the request's database, the auth secret and our origin. */
export type AuthContext = { db: Db; secret: string; baseURL: string };

const toStaff = (user: { id: string; name: string; email: string; role?: unknown }): Staff => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role as StaffRole,
});

/** HMACs under a key derived for the counters; IPv6 is counted per /64. */
const counterKeys = async (secret: string, email: string, ip: string) => {
  const key = await deriveSecret(secret, 'sign-in-counters');
  return {
    email: await keyedHash(key, `email:${email}`),
    ip: await keyedHash(key, `ip:${rateLimitNetwork(ip)}`),
  };
};

/**
 * Email and password sign-in. Unknown email and wrong password get the same answer. Every attempt
 * is counted before the password is checked (so concurrent requests can't slip past the limit),
 * and a blocked attempt costs no hash CPU. email must already be normalised (emailSchema).
 */
export const signIn = async (
  ctx: AuthContext,
  input: { email: string; password: string; ip: string; headers: Headers },
): Promise<{ staff: Staff; setCookies: string[] }> => {
  const keys = await counterKeys(ctx.secret, input.email, input.ip);
  const attempts = await countSignInAttempt(ctx.db, keys);
  if (attempts.email > SIGN_IN_LIMITS.email || attempts.ip > SIGN_IN_LIMITS.ip) {
    logger.warn({ event: 'staff_sign_in_rate_limited', errorCode: 'RATE_LIMITED' });
    throw new AppError('RATE_LIMITED');
  }

  const auth = createStaffAuth(ctx.db, ctx);
  try {
    const { headers, response } = await auth.api.signInEmail({
      body: { email: input.email, password: input.password },
      headers: input.headers,
      returnHeaders: true,
    });
    await forgiveSignIn(ctx.db, keys);
    // The response also carries the session token: it is dropped here and travels only in the
    // httpOnly cookie.
    return { staff: toStaff(response.user), setCookies: headers.getSetCookie() };
  } catch (error) {
    // The attempt is already counted; a wrong password just keeps it.
    if (isAPIError(error) && error.statusCode === 401) {
      logger.warn({ event: 'staff_sign_in_failed', errorCode: 'INVALID_CREDENTIALS' });
      throw new AppError('INVALID_CREDENTIALS');
    }
    throw error;
  }
};

/** Ends the session on the server and clears the cookie. Fine to call with no session. */
export const signOut = async (ctx: AuthContext, headers: Headers): Promise<string[]> => {
  const auth = createStaffAuth(ctx.db, ctx);
  const result = await auth.api.signOut({ headers, returnHeaders: true });
  return result.headers.getSetCookie();
};

/**
 * The staff member behind the session cookie, or null: no cookie, a bad signature, past the 12 h
 * end, or idle for more than an hour (then the session is deleted).
 */
export const authenticate = async (ctx: AuthContext, headers: Headers): Promise<Staff | null> => {
  const auth = createStaffAuth(ctx.db, ctx);
  const result = await auth.api.getSession({ headers });
  if (!result) return null;

  const activity = await sessionActivity(ctx.db, result.session.id);
  if (!activity?.active) {
    await deleteSession(ctx.db, result.session.id);
    return null;
  }
  if (activity.stale) await touchSession(ctx.db, result.session.id);
  return toStaff(result.user);
};

/** Deletes sign-in counters whose window has ended. Safe to run at any time, or twice. */
export const cleanUpSignInCounters = (db: Db): Promise<number> => deleteExpiredSignInWindows(db);

export type NewAdmin = { email: string; name: string; password: string };

const parse = <S extends z.ZodType>(schema: S, value: unknown, field: string): z.output<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError('VALIDATION_ERROR', { field, message: result.error.issues[0]?.message });
  }
  return result.data;
};

/**
 * Creates an admin with a password, and its audit row, in one transaction. Used only by the
 * admin:create script; there is no endpoint for it. EMAIL_TAKEN if the email is already staff.
 */
export const createAdmin = async (db: Db, input: NewAdmin): Promise<{ id: string }> => {
  const email = parse(emailSchema, input.email, 'email');
  const password = parse(passwordSchema, input.password, 'password');
  const name = input.name.trim();
  if (!name) throw new AppError('VALIDATION_ERROR', { field: 'name' });

  // Hash before the transaction opens: it is the slow part and touches no rows.
  const passwordHash = await hashPassword(password);
  return withTx(
    db,
    async (tx) => {
      const user = await insertStaffWithPassword(tx, { email, name, role: 'admin', passwordHash });
      await record(tx, {
        actor: { type: 'system', name: 'admin-script' },
        action: 'staff_user.created',
        entity: { type: 'staff_user', id: user.id },
        after: { email, name, role: 'admin' },
      });
      return user;
    },
    { constraints: { staff_users_email_key: { code: 'EMAIL_TAKEN', field: 'email' } } },
  );
};
