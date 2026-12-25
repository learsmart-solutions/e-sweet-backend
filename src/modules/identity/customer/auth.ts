import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { emailOTP } from 'better-auth/plugins/email-otp';
import type { GoogleProfile } from 'better-auth/social-providers';
import type { Db } from '../../../shared/db';
import { logger } from '../../../shared/logger';
import type { GoogleClaims } from './google';
import { hashPassword, verifyPassword } from '../common/password';
import { newReferralCode } from './referral';
import { userAccounts, userSessions, users, userVerifications } from './tables';
import { keyedHash } from '../common/tokens';

export const CUSTOMER_SESSION_COOKIE = '__Host-esweet_session';
export const CUSTOMER_SESSION_DAYS = 30;
/** Held by the browser that signed up (or knows the password): the emailed code needs it. */
export const SIGNUP_COOKIE = '__Host-esweet_signup';
export const SIGNUP_COOKIE_SECONDS = 24 * 60 * 60;
export const CODE_MINUTES = 10;
export const CODE_TRIES = 3;

export type CustomerAuthOptions = {
  secret: string;
  baseURL: string;
  /** HMAC key for stored codes (derived from the auth secret), so a leaked table can't be reversed. */
  codeKey: string;
  /**
   * Only for Google sign-in: our client ID and the one ID token this request may sign in with,
   * already verified by our own GoogleIdTokenVerifier (which also refused an unverified Google
   * email). Absent: no Google provider, so no other route needs GOOGLE_CLIENT_ID.
   */
  google?: { clientId: string; idToken: string; claims: GoogleClaims };
};

/**
 * Better Auth for customers, built per request on the request's database client, on its own tables
 * (users, user_sessions, user_accounts, user_verifications). Only our routes call it (auth.api.*);
 * its HTTP handler is never mounted. Same safety settings as the staff instance.
 */
export const createCustomerAuth = (db: Db, options: CustomerAuthOptions) =>
  betterAuth({
    secret: options.secret,
    baseURL: options.baseURL,
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: users,
        session: userSessions,
        account: userAccounts,
        verification: userVerifications,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // Sign-up is ours (customerService.signUp), so an unverified account can be replaced in one
      // transaction.
      disableSignUp: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: {
        hash: hashPassword,
        verify: ({ hash, password }) => verifyPassword(hash, password),
      },
    },
    emailVerification: { autoSignInAfterVerification: true },
    user: {
      additionalFields: {
        referralCode: { type: 'string', required: false, input: false },
      },
    },
    account: {
      // Google links to an account only when that account's email is verified (Better Auth's
      // requireLocalEmailVerified, on by default). Unverified ones are removed first, by us.
      accountLinking: { enabled: true, trustedProviders: ['google'] },
    },
    databaseHooks: {
      user: {
        create: {
          // Google sign-ups: names go to prefill (by us), never to name; every user gets a code.
          before: async (user) => ({
            data: { ...user, name: '', referralCode: newReferralCode() },
          }),
        },
      },
      account: {
        // Google's tokens are only needed during sign-in: never stored.
        create: {
          before: async (account) => ({
            data: { ...account, idToken: null, accessToken: null, refreshToken: null },
          }),
        },
        update: {
          before: async (account) => ({
            data: { ...account, idToken: null, accessToken: null, refreshToken: null },
          }),
        },
      },
    },
    socialProviders: options.google && {
      google: {
        clientId: options.google.clientId,
        // The ID-token flow needs no client secret.
        clientSecret: '',
        verifyIdToken: async (token) =>
          options.google !== undefined &&
          token === options.google.idToken &&
          options.google.claims.emailVerified,
        getUserInfo: async () => {
          if (!options.google) return null;
          const { claims } = options.google;
          return {
            user: {
              email: claims.email.toLowerCase(),
              emailVerified: true,
              name: '',
            },
            // Better Auth reads only sub (the account key) from the profile; the rest of Google's
            // profile is not needed, so a partial one is cast to its type.
            data: { sub: claims.sub, email: claims.email, email_verified: true } as GoogleProfile,
          };
        },
      },
    },
    session: {
      expiresIn: CUSTOMER_SESSION_DAYS * 24 * 60 * 60,
      // Used after a day, the session is pushed to 30 days from then.
      updateAge: 24 * 60 * 60,
      // Look the session up in Postgres every time, so logout and reset apply at once.
      cookieCache: { enabled: false },
    },
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: CODE_MINUTES * 60,
        allowedAttempts: CODE_TRIES,
        storeOTP: { hash: (otp) => keyedHash(options.codeKey, otp) },
        disableSignUp: true,
        // Codes are made with createVerificationOTP and emailed by our service, after the
        // database work: Better Auth never sends anything itself.
        sendVerificationOTP: async () => undefined,
      }),
    ],
    advanced: {
      database: { generateId: 'uuid' },
      // Sessions don't need the IP (personal data under the NDPA).
      ipAddress: { disableIpTracking: true },
      // __Host- needs Secure, Path=/ and no Domain; see the staff instance.
      useSecureCookies: false,
      cookies: { session_token: { name: CUSTOMER_SESSION_COOKIE } },
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: 'strict', path: '/' },
    },
    // Our limits are in Postgres; Better Auth's own is in memory.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    logger: {
      level: 'error',
      // Better Auth's messages and arguments can hold emails or tokens: only the level is kept.
      log: (level) => logger.error({ event: 'better_auth_log', errorCode: String(level) }),
    },
  });

export type CustomerAuth = ReturnType<typeof createCustomerAuth>;
