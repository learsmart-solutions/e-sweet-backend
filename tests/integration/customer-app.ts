import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { expect } from 'vitest';
import { buildApp } from '../../src';
import type {
  EmailCodeMessage,
  EmailSender,
  GoogleClaims,
  GoogleIdTokenVerifier,
  SmsCodeMessage,
  SmsSender,
} from '../../src/modules/identity';
import type { PaystackGateway } from '../../src/modules/payments';
import type { Clock } from '../../src/shared/time';
import { testDatabaseUrl } from './database-url';

/**
 * Drives the real app (routes, middleware, Better Auth) against the test database for customer
 * sign-in. Email and Google are fakes: FakeEmail keeps every code it was asked to send, and
 * FakeGoogle answers for the ID tokens a test registers. Writes commit for real: call
 * resetCustomerTables between tests.
 */

export const ORIGIN = 'https://esweet.test';
/** A preview deployment's origin: writes work there only from that same origin. */
export const PREVIEW_ORIGIN = 'https://pr-42.esweet-web.pages.dev';
export const CUSTOMER_COOKIE = '__Host-esweet_session';
export const PASSWORD = 'Jollof#2026';
export const NEW_PASSWORD = 'Suya#Night9';
export const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
/** A throwaway Paystack key for this test run, made fresh each time. Not a real key. */
export const PAYSTACK_TEST_SECRET = `sk_test_${randomBytes(20).toString('hex')}`;

const baseEnv = {
  APP_ENV: 'local',
  HYPERDRIVE: { connectionString: testDatabaseUrl() },
  // A throwaway signing key for this test run, made fresh each time. Not a real secret.
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
  // The business setting under review with Heritage: false until he decides.
  REQUIRE_PHONE_VERIFIED: 'false',
  PAYSTACK_SECRET_KEY: PAYSTACK_TEST_SECRET,
};

/** Keeps every code the app asked to send. `failNext` makes the next send throw (provider down). */
export class FakeEmail implements EmailSender {
  sent: EmailCodeMessage[] = [];
  failNext = false;

  async sendCode(message: EmailCodeMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('email provider unavailable (test)');
    }
    this.sent.push(message);
  }

  sentTo(email: string): EmailCodeMessage[] {
    return this.sent.filter((m) => m.to === email);
  }

  /** The last code sent to this address for this purpose; fails the test if there is none. */
  lastCode(email: string, purpose: EmailCodeMessage['purpose'] = 'verify_email'): string {
    const found = this.sentTo(email).filter((m) => m.purpose === purpose);
    expect(found.length, `a ${purpose} code sent to ${email}`).toBeGreaterThan(0);
    return found[found.length - 1]!.code;
  }
}

/** Keeps every text the app asked to send. `failNext` makes the next send throw (provider down). */
export class FakeSms implements SmsSender {
  sent: SmsCodeMessage[] = [];
  failNext = false;

  async sendCode(message: SmsCodeMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('SMS provider unavailable (test)');
    }
    this.sent.push(message);
  }

  sentTo(phone: string): SmsCodeMessage[] {
    return this.sent.filter((m) => m.to === phone);
  }

  /** The last code texted to this number; fails the test if there is none. */
  lastCode(phone: string): string {
    const found = this.sentTo(phone);
    expect(found.length, `a code texted to ${phone}`).toBeGreaterThan(0);
    return found[found.length - 1]!.code;
  }
}

/** Answers only for tokens the test registered; anything else is an invalid token. */
export class FakeGoogle {
  private tokens = new Map<string, GoogleClaims>();
  verify: GoogleIdTokenVerifier = async (idToken) => this.tokens.get(idToken) ?? null;

  /** Registers a token for these claims and returns it. */
  token(claims: Partial<GoogleClaims> & { email: string }): string {
    const token = `google-token-${randomBytes(8).toString('hex')}`;
    this.tokens.set(token, {
      sub: claims.sub ?? `google-sub-${claims.email}`,
      email: claims.email,
      emailVerified: claims.emailVerified ?? true,
      givenName: 'givenName' in claims ? claims.givenName! : 'Ada',
      familyName: 'familyName' in claims ? claims.familyName! : 'Obi',
    });
    return token;
  }
}

type CallOptions = {
  body?: unknown;
  cookie?: string;
  /** CF-Connecting-IP; Cloudflare always sets it in front of the Worker. */
  ip?: string;
  /** The Origin header; null sends none. */
  origin?: string | null;
  /** Sec-Fetch-Site; sent as same-origin unless given (null sends none). */
  secFetchSite?: string | null;
  /** The site the request is sent to (defaults to ORIGIN): a preview link serves /api on its own host. */
  site?: string;
  /** Extra request headers, e.g. Idempotency-Key. */
  headers?: Record<string, string>;
  /** Sent exactly as given (a webhook's bytes), in place of a JSON-encoded body. */
  rawBody?: string;
};

export const customerClient = (
  deps: {
    email: FakeEmail;
    google: FakeGoogle;
    sms?: FakeSms;
    clock?: Clock;
    paystack?: PaystackGateway;
  },
  envOverrides: Record<string, string> = {},
) => {
  const app = buildApp({
    email: deps.email,
    google: deps.google.verify,
    sms: deps.sms ?? new FakeSms(),
    clock: deps.clock,
    paystack: deps.paystack,
  });
  const env = { ...baseEnv, ...envOverrides };

  const call = async (method: string, path: string, options: CallOptions = {}) => {
    const {
      body,
      cookie,
      ip = '203.0.113.50',
      origin = ORIGIN,
      secFetchSite = 'same-origin',
      site = ORIGIN,
      headers = {},
      rawBody,
    } = options;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;
    const res = await app.request(
      `${site}/api${path}`,
      {
        method,
        headers: {
          'CF-Connecting-IP': ip,
          ...(origin === null ? {} : { Origin: origin }),
          ...(secFetchSite === null ? {} : { 'Sec-Fetch-Site': secFetchSite }),
          ...(body === undefined && rawBody === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      },
      env,
      ctx,
    );
    await Promise.all(pending);
    return res;
  };

  return {
    call,
    signup: (email: string, password = PASSWORD, options: CallOptions = {}) =>
      call('POST', '/auth/signup', { ...options, body: { email, password } }),
    verifyEmail: (email: string, code: string, options: CallOptions = {}) =>
      call('POST', '/auth/verify-email', { ...options, body: { email, code } }),
    resendCode: (email: string, options: CallOptions = {}) =>
      call('POST', '/auth/resend-code', { ...options, body: { email } }),
    login: (email: string, password = PASSWORD, options: CallOptions = {}) =>
      call('POST', '/auth/login', { ...options, body: { email, password } }),
    google: (idToken: string, options: CallOptions = {}) =>
      call('POST', '/auth/google', { ...options, body: { idToken } }),
    forgotPassword: (email: string, options: CallOptions = {}) =>
      call('POST', '/auth/forgot-password', { ...options, body: { email } }),
    resetPassword: (
      email: string,
      code: string,
      newPassword = NEW_PASSWORD,
      options: CallOptions = {},
    ) => call('POST', '/auth/reset-password', { ...options, body: { email, code, newPassword } }),
    verifyResetCode: (email: string, code: string, options: CallOptions = {}) =>
      call('POST', '/auth/verify-reset-code', { ...options, body: { email, code } }),
    resetPasswordWithToken: (
      email: string,
      resetToken: string,
      newPassword = NEW_PASSWORD,
      options: CallOptions = {},
    ) =>
      call('POST', '/auth/reset-password', {
        ...options,
        body: { email, resetToken, newPassword },
      }),
    logout: (cookie: string, options: CallOptions = {}) =>
      call('POST', '/auth/logout', { ...options, cookie }),
    me: (cookie: string) => call('GET', '/me', { cookie }),
    updateMe: (cookie: string, body: unknown) => call('PATCH', '/me', { cookie, body }),
    sendPhoneCode: (cookie: string, options: CallOptions = {}) =>
      call('POST', '/me/phone/send-code', { ...options, cookie }),
    verifyPhone: (cookie: string, code: string, options: CallOptions = {}) =>
      call('POST', '/me/phone/verify', { ...options, cookie, body: { code } }),
  };
};

export type CustomerClient = ReturnType<typeof customerClient>;

/** `name=value` of the customer session cookie a response sets, for the next request. */
export const customerCookie = (res: Response): string => {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${CUSTOMER_COOKIE}=`));
  if (!line) throw new Error('no customer session cookie was set');
  return line.split(';')[0]!;
};

let counter = 0;
/** A fresh address for each test, so tests never share an account. */
export const newEmail = (label = 'customer') => `${label}-${++counter}-${Date.now()}@esweet.test`;

/** Signs up and verifies the email; returns the session cookie. */
export const verifiedCustomer = async (
  client: CustomerClient,
  email: FakeEmail,
  address = newEmail(),
): Promise<{ email: string; cookie: string; id: string }> => {
  expect((await client.signup(address)).status).toBe(200);
  const res = await client.verifyEmail(address, email.lastCode(address));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  return { email: address, cookie: customerCookie(res), id: body.user.id };
};

export type ErrorBody = { code: string; field: string | null; message: string };
export const errorOf = async (res: Response): Promise<ErrorBody> =>
  ((await res.json()) as { error: ErrorBody }).error;

/**
 * Moves every rate-limit record back in time, as if that many seconds had passed: the fixed
 * windows (auth_rate_limits) and the sliding-window attempt log (auth_attempts).
 */
export const rewindRateLimits = async (client: Client, seconds: number): Promise<void> => {
  await client.query(
    `update auth_rate_limits set window_started_at = window_started_at - make_interval(secs => $1)`,
    [seconds],
  );
  await client.query(
    `update auth_attempts set attempted_at = attempted_at - make_interval(secs => $1)`,
    [seconds],
  );
};

/** Empties every customer table (sessions, accounts and codes go with users) and the counters. */
export const resetCustomerTables = async (client: Client): Promise<void> => {
  await client.query('truncate users, user_verifications, auth_rate_limits, auth_attempts cascade');
};
