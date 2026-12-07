import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import type { Db } from '../../../shared/db';
import { logger } from '../../../shared/logger';
import { hashPassword, verifyPassword } from '../common/password';
import { staffAccounts, staffSessions, staffUsers, staffVerifications } from './tables';

export const SESSION_COOKIE = '__Host-esweet_staff_session';
export const SESSION_HOURS = 12;

/**
 * Better Auth for staff only, built per request on the request's database client. Only our own
 * routes call it (auth.api.*); its HTTP handler is never mounted, so none of its other endpoints
 * (sign-up, password reset, ...) exist.
 */
export const createStaffAuth = (db: Db, options: { secret: string; baseURL: string }) =>
  betterAuth({
    secret: options.secret,
    baseURL: options.baseURL,
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: staffUsers,
        session: staffSessions,
        account: staffAccounts,
        verification: staffVerifications,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // Staff accounts come only from an invite or the admin:create script.
      disableSignUp: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: {
        hash: hashPassword,
        verify: ({ hash, password }) => verifyPassword(hash, password),
      },
    },
    user: {
      additionalFields: { role: { type: 'string', required: true, input: false } },
    },
    session: {
      expiresIn: SESSION_HOURS * 60 * 60,
      // A fixed 12 h: using the session never pushes the end back (the idle limit is ours).
      disableSessionRefresh: true,
      // Look the session up in Postgres every time, so sign-out and role changes apply at once.
      cookieCache: { enabled: false },
    },
    advanced: {
      database: { generateId: 'uuid' },
      // Sessions don't need the IP (personal data under the NDPA); the sign-in limit keys it
      // through an HMAC instead.
      ipAddress: { disableIpTracking: true },
      // __Host- needs Secure, Path=/ and no Domain. Better Auth would add its own __Secure-
      // prefix when useSecureCookies is on, so it is off and the attributes are set here.
      useSecureCookies: false,
      cookies: { session_token: { name: SESSION_COOKIE } },
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: 'strict', path: '/' },
    },
    // Our sign-in limit is in Postgres (repo.ts); Better Auth's own is in memory.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    logger: {
      level: 'error',
      // Better Auth's messages and arguments can hold emails or origins: only the level is kept.
      log: (level) => logger.error({ event: 'better_auth_log', errorCode: String(level) }),
    },
  });

export type StaffAuth = ReturnType<typeof createStaffAuth>;
