import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, type Connection } from './harness';
import {
  CUSTOMER_COOKIE,
  SIGNUP_COOKIE,
  FakeEmail,
  FakeGoogle,
  NEW_PASSWORD,
  ORIGIN,
  PASSWORD,
  PREVIEW_ORIGIN,
  THIRTY_DAYS_SECONDS,
  customerClient,
  customerCookie,
  errorOf,
  newEmail,
  resetCustomerTables,
  rewindRateLimits,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';
import { staffClient } from './staff-app';
import { cleanUpExpiredCodes } from '../../src/modules/identity';

// Commits for real through the app; every test starts from empty customer tables.
let conn: Connection;
let email: FakeEmail;
let google: FakeGoogle;
let client: ReturnType<typeof customerClient>;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  email = new FakeEmail();
  google = new FakeGoogle();
  client = customerClient({ email, google });
});
afterAll(async () => {
  if (conn) await resetCustomerTables(conn.client);
  await conn?.end();
});

const count = async (sql: string, params: unknown[] = []) =>
  (await conn.client.query(sql, params)).rowCount ?? 0;
const userIdOf = async (address: string) =>
  (await conn.client.query<{ id: string }>('select id from users where email = $1', [address]))
    .rows[0]?.id;
/** Moves every code's expiry into the past. */
const expireCodes = () =>
  conn.client.query(`update user_verifications set expires_at = now() - interval '1 second'`);
/** Lets the 45-second resend wait pass. */
const passResendWait = () => rewindRateLimits(conn.client, 46);
/** Lets a whole hour pass for the hourly caps (and every shorter window). */
const passHour = () => rewindRateLimits(conn.client, 3601);
const WRONG = 'Wrong#Password1';
/**
 * A customer's own referral code. Every account gets one when it is created; customers will read
 * it from GET /me/referral (not in S6), so the test reads it from the database.
 */
const ownReferralCode = async (address: string) =>
  (
    await conn.client.query<{ referral_code: string }>(
      'select referral_code from users where email = $1',
      [address],
    )
  ).rows[0]!.referral_code;
/** A customer with a complete profile, and their own referral code. */
const completeCustomer = async (c: CustomerClient = client) => {
  const who = await verifiedCustomer(c, email);
  await c.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' });
  return { ...who, myReferralCode: await ownReferralCode(who.email) };
};
const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

const cookieNames = (res: Response) => res.headers.getSetCookie().map((c) => c.split('=')[0]);

describe('sign-up', () => {
  it('creates an unverified account, emails a 6-digit code and sets no session', async () => {
    const address = newEmail();

    const res = await client.signup(address);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'verification_required',
      resendAvailableInSeconds: 45,
    });
    // Only the cookie that lets this browser enter the code: no session.
    expect(cookieNames(res)).toEqual([SIGNUP_COOKIE]);
    expect(email.lastCode(address)).toMatch(/^\d{6}$/);
    expect(email.sentTo(address)[0]!.expiresInMinutes).toBe(10);
    expect(
      await count('select 1 from users where email = $1 and email_verified = false', [address]),
    ).toBe(1);
  });

  it('stores the code only as a hash', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);

    const { rows } = await conn.client.query<{ value: string }>(
      'select value from user_verifications',
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.value).not.toContain(code);
  });

  it('normalises the email: case and spaces make no second account', async () => {
    const { email: address } = await verifiedCustomer(client, email);

    const res = await client.signup(` ${address.toUpperCase()} `);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'EMAIL_TAKEN', field: 'email' });
  });

  it('answers EMAIL_TAKEN for a verified password account, also when Google is linked too', async () => {
    const { email: verified } = await verifiedCustomer(client, email);
    const both = (await verifiedCustomer(client, email)).email;
    await client.google(google.token({ email: both }));

    for (const address of [verified, both]) {
      const res = await client.signup(address);
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toMatchObject({ code: 'EMAIL_TAKEN', field: 'email' });
    }
    expect(email.sentTo(verified)).toHaveLength(1);
  });

  it('answers USE_GOOGLE for an email that signs in with Google only, and sends nothing', async () => {
    const googleOnly = newEmail('google');
    expect((await client.google(google.token({ email: googleOnly }))).status).toBe(200);

    const res = await client.signup(googleOnly);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('USE_GOOGLE');
    expect(email.sentTo(googleOnly)).toHaveLength(0);
    expect((await client.login(googleOnly, PASSWORD)).status).toBe(409);
  });

  it('signing up again for an email nobody verified replaces the password; the first one never works', async () => {
    // Someone signs up with an address they don't own; the real owner then signs up.
    const address = newEmail();
    await client.signup(address, 'Squatter#2026');
    await passResendWait();

    const res = await client.signup(address, PASSWORD);
    expect(res.status).toBe(200);
    expect((await client.verifyEmail(address, email.lastCode(address))).status).toBe(200);

    expect((await client.login(address, 'Squatter#2026')).status).toBe(401);
    expect((await client.login(address, PASSWORD)).status).toBe(200);
    expect(await count('select 1 from users where email = $1', [address])).toBe(1);
  });

  it.each([
    ['too short', 'Ab#1234'],
    ['no uppercase letter', 'jollof#2026'],
    ['no special character', 'Jollof2026'],
    ['a space', 'Jollof #2026'],
    ['longer than 128 characters', `A#${'a'.repeat(127)}`],
  ])('refuses a password with %s: 422 on password, no account, no email', async (_label, pw) => {
    const address = newEmail();

    const res = await client.signup(address, pw);

    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'password' });
    expect(await userIdOf(address)).toBeUndefined();
    expect(email.sent).toHaveLength(0);
  });

  it('refuses a malformed email with 422 on email', async () => {
    const res = await client.signup('not-an-email');
    expect(res.status).toBe(422);
    expect((await errorOf(res)).field).toBe('email');
  });

  it('when the email provider is down: 503, and the code can be resent later', async () => {
    const address = newEmail();
    email.failNext = true;

    const res = await client.signup(address);

    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('DEPENDENCY_UNAVAILABLE');
    await passResendWait();
    expect((await client.resendCode(address)).status).toBe(200);
    expect((await client.verifyEmail(address, email.lastCode(address))).status).toBe(200);
  });

  it('needs our own origin (CSRF)', async () => {
    const res = await client.signup(newEmail(), PASSWORD, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(email.sent).toHaveLength(0);
  });
});

describe('verifying the email', () => {
  it('the right code verifies the email and signs in: 30-day __Host- cookie, no token in the body', async () => {
    const address = newEmail();
    await client.signup(address);

    const res = await client.verifyEmail(address, email.lastCode(address));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      user: {
        email: address,
        emailVerified: true,
        providers: ['password'],
        prefill: null,
        profile: { complete: false, nextStep: 'complete_profile' },
      },
    });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const attributes = cookies[0]!.split(';').map((part) => part.trim().toLowerCase());
    expect(cookies[0]!.startsWith(`${CUSTOMER_COOKIE}=`)).toBe(true);
    expect(attributes).toEqual(
      expect.arrayContaining([
        'httponly',
        'secure',
        'samesite=strict',
        'path=/',
        `max-age=${THIRTY_DAYS_SECONDS}`,
      ]),
    );
    expect(attributes.some((part) => part.startsWith('domain='))).toBe(false);
    const token = decodeURIComponent(customerCookie(res).split('=')[1]!).split('.')[0]!;
    expect(JSON.stringify(body)).not.toContain(token);
  });

  it('a wrong code is CODE_INVALID on field code', async () => {
    const address = newEmail();
    await client.signup(address);

    const res = await client.verifyEmail(address, wrongCode(email.lastCode(address)));

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'CODE_INVALID', field: 'code' });
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('after 3 wrong tries the code is CODE_LOCKED, even the right one', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);

    for (let i = 0; i < 2; i++) {
      expect((await errorOf(await client.verifyEmail(address, wrongCode(code)))).code).toBe(
        'CODE_INVALID',
      );
    }
    expect((await errorOf(await client.verifyEmail(address, wrongCode(code)))).code).toBe(
      'CODE_LOCKED',
    );
    const res = await client.verifyEmail(address, code);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_LOCKED');
    expect(await count('select 1 from users where email = $1 and email_verified', [address])).toBe(
      0,
    );
  });

  it('a new code after a lock works', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);
    for (let i = 0; i < 3; i++) await client.verifyEmail(address, wrongCode(code));
    await passResendWait();

    expect((await client.resendCode(address)).status).toBe(200);

    expect((await client.verifyEmail(address, email.lastCode(address))).status).toBe(200);
  });

  it('an expired code is CODE_EXPIRED', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);
    await expireCodes();

    const res = await client.verifyEmail(address, code);

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'CODE_EXPIRED', field: 'code' });
  });

  it('a code works once', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);
    expect((await client.verifyEmail(address, code)).status).toBe(200);

    const again = await client.verifyEmail(address, code);

    expect(again.status).toBe(400);
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it('a code for an unknown email is SIGN_UP_AGAIN, as for a sign-up from another browser', async () => {
    const res = await client.verifyEmail(newEmail(), '123456');
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('SIGN_UP_AGAIN');
  });

  it('a code that is not 6 digits is a VALIDATION_ERROR on code', async () => {
    const address = newEmail();
    await client.signup(address);
    for (const code of ['12345', '1234567', 'abcdef']) {
      const res = await client.verifyEmail(address, code);
      expect(res.status).toBe(422);
      expect((await errorOf(res)).field).toBe('code');
    }
  });
});

describe('codes under concurrent requests', () => {
  it('5 wrong tries sent at once still lock the code after 3: the right code then fails', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => client.verifyEmail(address, wrongCode(code))),
    );

    expect(results.every((res) => res.status === 400)).toBe(true);
    const res = await client.verifyEmail(address, code);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_LOCKED');
  });

  it('the right code sent twice at once works once: one session, one 400', async () => {
    const address = newEmail();
    await client.signup(address);
    const code = email.lastCode(address);

    const results = await Promise.all([
      client.verifyEmail(address, code),
      client.verifyEmail(address, code),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
    const id = await userIdOf(address);
    expect(await count('select 1 from user_sessions where user_id = $1', [id])).toBe(1);
  });

  it('the right reset code sent twice at once resets once', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await client.forgotPassword(address);
    const code = email.lastCode(address, 'reset_password');

    const results = await Promise.all([
      client.resetPassword(address, code, NEW_PASSWORD),
      client.resetPassword(address, code, 'Other#Pass99'),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });
});

describe('resending the code', () => {
  it('within 45 seconds: 429 with Retry-After, and nothing is sent', async () => {
    const address = newEmail();
    await client.signup(address);

    const res = await client.resendCode(address);

    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe('RATE_LIMITED');
    const wait = Number(res.headers.get('Retry-After'));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(45);
    expect(email.sentTo(address)).toHaveLength(1);
  });

  it('after 45 seconds: a new code, and the old one stops working', async () => {
    const address = newEmail();
    await client.signup(address);
    const first = email.lastCode(address);
    await passResendWait();

    const res = await client.resendCode(address);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'code_sent', resendAvailableInSeconds: 45 });
    const second = email.lastCode(address);
    if (second !== first) {
      expect((await client.verifyEmail(address, first)).status).toBe(400);
    }
    expect((await client.verifyEmail(address, second)).status).toBe(200);
  });

  it('answers the same for an unknown email and a verified one, and sends nothing', async () => {
    const { email: verified } = await verifiedCustomer(client, email);
    await passResendWait();
    const unknown = newEmail();

    const a = await client.resendCode(unknown);
    const b = await client.resendCode(verified);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toEqual(await b.json());
    expect(email.sentTo(unknown)).toHaveLength(0);
    expect(email.sentTo(verified)).toHaveLength(1);
  });

  it('the 45-second wait applies to unknown emails too, so it reveals nothing', async () => {
    const unknown = newEmail();
    expect((await client.resendCode(unknown)).status).toBe(200);
    expect((await client.resendCode(unknown)).status).toBe(429);
  });
});

// On top of the 45-second wait: per hour, at most 5 per email and 20 per IP on each of sign-up,
// resend and forgot-password. Unknown emails count the same, so the caps reveal nothing.
describe('hourly caps on sign-up, resend and forgot-password', () => {
  it('a 6th resend to one email in an hour is refused, even after the 45-second wait', async () => {
    const address = newEmail();
    await client.signup(address);
    for (let i = 0; i < 5; i++) {
      await passResendWait();
      expect((await client.resendCode(address)).status).toBe(200);
    }
    await passResendWait();

    const res = await client.resendCode(address);

    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(45);
    expect(email.sentTo(address)).toHaveLength(6);
    await passHour();
    expect((await client.resendCode(address)).status).toBe(200);
  });

  it('a 6th forgot-password for one email in an hour is refused', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    for (let i = 0; i < 5; i++) {
      expect((await client.forgotPassword(address)).status).toBe(200);
      await passResendWait();
    }

    expect((await client.forgotPassword(address)).status).toBe(429);
  });

  it('a 6th sign-up for one email in an hour is refused (each replaces an unverified one)', async () => {
    const address = newEmail();
    for (let i = 0; i < 5; i++) {
      expect((await client.signup(address)).status).toBe(200);
      await passResendWait();
    }

    expect((await client.signup(address)).status).toBe(429);
  });

  it.each([
    ['sign-up', (c: CustomerClient, ip: string) => c.signup(newEmail(), PASSWORD, { ip })],
    ['resend', (c: CustomerClient, ip: string) => c.resendCode(newEmail(), { ip })],
    ['forgot-password', (c: CustomerClient, ip: string) => c.forgotPassword(newEmail(), { ip })],
  ])('the 21st %s from one IP in an hour is refused; another IP is not', async (_label, send) => {
    for (let i = 0; i < 20; i++) {
      expect((await send(client, '198.51.100.40')).status).toBe(200);
    }

    expect((await send(client, '198.51.100.40')).status).toBe(429);
    expect((await send(client, '198.51.100.41')).status).toBe(200);
  });
});

describe('hourly cap on code checks per IP (verify-email and reset-password together)', () => {
  const ATTACKER = '198.51.100.60';

  it('the 31st code check from one IP in an hour is refused before any code is tried', async () => {
    // One IP guessing across many addresses, three tries or fewer at each: verify and reset share
    // the cap.
    for (let i = 0; i < 15; i++) {
      const verify = await client.verifyEmail(newEmail(), '000000', { ip: ATTACKER });
      expect(verify.status).toBe(400);
      const reset = await client.resetPassword(newEmail(), '000000', NEW_PASSWORD, {
        ip: ATTACKER,
      });
      expect(reset.status).toBe(400);
    }
    const address = newEmail();
    expect((await client.signup(address)).status).toBe(200);
    const code = email.lastCode(address);

    const refused = await client.verifyEmail(address, code, { ip: ATTACKER });
    expect(refused.status).toBe(429);
    expect((await errorOf(refused)).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    const resetRefused = await client.resetPassword(address, code, NEW_PASSWORD, { ip: ATTACKER });
    expect(resetRefused.status).toBe(429);

    // The refused checks used none of the owner's tries: the code still works from their own IP.
    expect((await client.verifyEmail(address, code, { ip: '198.51.100.61' })).status).toBe(200);
    await passHour();
    expect((await client.verifyEmail(newEmail(), '000000', { ip: ATTACKER })).status).toBe(400);
  });
});

describe('login', () => {
  it('signs in a verified customer with the 30-day cookie', async () => {
    const { email: address, id } = await verifiedCustomer(client, email);

    const res = await client.login(address);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { id, email: address } });
    expect(customerCookie(res)).toContain(`${CUSTOMER_COOKIE}=`);
  });

  it('a wrong password and an unknown email get the same 401', async () => {
    const { email: address } = await verifiedCustomer(client, email);

    const wrong = await client.login(address, 'Wrong#Password1');
    const unknown = await client.login(newEmail());

    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(await errorOf(res)).toMatchObject({ code: 'INVALID_CREDENTIALS', field: null });
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it('an unverified email with the right password is EMAIL_NOT_VERIFIED; with a wrong one, 401', async () => {
    const address = newEmail();
    await client.signup(address);

    const right = await client.login(address);
    const wrong = await client.login(address, 'Wrong#Password1');

    expect(right.status).toBe(403);
    expect((await errorOf(right)).code).toBe('EMAIL_NOT_VERIFIED');
    expect(cookieNames(right)).toEqual([SIGNUP_COOKIE]);
    expect(cookieNames(wrong)).toEqual([]);
    expect(wrong.status).toBe(401);
  });

  it('a Google-only account trying a password gets USE_GOOGLE', async () => {
    const address = newEmail('google');
    await client.google(google.token({ email: address }));

    const res = await client.login(address, PASSWORD);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('USE_GOOGLE');
  });

  it('customer and staff counters are separate: staff failures do not throttle the customer', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    const staff = staffClient();
    for (let i = 0; i < 11; i++) await staff.signIn(address, WRONG);

    expect((await client.login(address)).status).toBe(200);
  });

  it('logs failed sign-ins without the email or the code', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await client.login(address, 'Wrong#Password1');
      const lines = warn.mock.calls.map((call) => String(call[0])).join(' ');
      expect(lines).toContain('customer_sign_in_failed');
      expect(lines).not.toContain(address);
    } finally {
      warn.mockRestore();
    }
  });
});

// The login throttle is a sliding window of 15 minutes (a network is an IP, or an IPv6 /64):
// at most 10 failed passwords per email from one network, 20 per network across emails, and 100
// per email across all networks. A stranger's wrong passwords block only the stranger; the last
// limit slows guessing spread over many networks. Each failure stops counting 15 minutes after it
// happened. Failures are counted before the password is checked; a success clears that email's
// failures on that network.
describe('login throttle (sliding 15-minute window, 10 per email and network, 20 per network, 100 per email)', () => {
  const failTimes = async (address: string, times: number, ip?: string) => {
    for (let i = 0; i < times; i++) {
      expect((await client.login(address, WRONG, { ip })).status).toBe(401);
    }
  };

  it('the 11th try for an email from one network inside 15 minutes is refused, even with the right password', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 10);

    const res = await client.login(address);

    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe('RATE_LIMITED');
    expect(res.headers.getSetCookie()).toEqual([]);
    const wait = Number(res.headers.get('Retry-After'));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(15 * 60);
  });

  it('wrong passwords from another network do not lock the customer out, however many it sends', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 10, '198.51.100.66');
    // Refused tries must not add up to the limit across networks.
    for (let i = 0; i < 100; i++) {
      expect((await client.login(address, WRONG, { ip: '198.51.100.66' })).status).toBe(429);
    }

    expect((await client.login(address, PASSWORD, { ip: '203.0.113.7' })).status).toBe(200);
    // The customer signing in gives the other network no more guesses.
    expect((await client.login(address, WRONG, { ip: '198.51.100.66' })).status).toBe(429);
  });

  // 100 real password hashes: longer than the default timeout on a slow machine.
  it(
    'guessing one email from many networks at once gets no more than 100 password checks; a reset lets the customer in',
    { timeout: 240_000 },
    async () => {
      const { email: address } = await verifiedCustomer(client, email);
      const networks = Array.from({ length: 11 }, (_, i) => `198.51.100.${100 + i}`);

      const statuses: number[] = [];
      for (let round = 0; round < 10; round++) {
        const answers = await Promise.all(
          networks.map((ip) => client.login(address, WRONG, { ip })),
        );
        statuses.push(...answers.map((res) => res.status));
      }

      expect(statuses.filter((s) => s === 401)).toHaveLength(100);
      expect(statuses.filter((s) => s === 429)).toHaveLength(10);
      const refused = await client.login(address, PASSWORD, { ip: '203.0.113.7' });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);

      // The emailed code proves who owns the account, so the reset clears the way for its owner.
      await client.forgotPassword(address, { ip: '203.0.113.7' });
      const reset = await client.resetPassword(
        address,
        email.lastCode(address, 'reset_password'),
        NEW_PASSWORD,
        { ip: '203.0.113.7' },
      );
      expect(reset.status).toBe(200);
      expect((await client.login(address, NEW_PASSWORD, { ip: '203.0.113.7' })).status).toBe(200);
    },
  );

  it('a password reset lets a customer blocked by their own mistakes back in, on the same network', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 10);
    expect((await client.login(address)).status).toBe(429);

    await client.forgotPassword(address);
    const reset = await client.resetPassword(address, email.lastCode(address, 'reset_password'));

    expect(reset.status).toBe(200);
    expect((await client.login(address, NEW_PASSWORD)).status).toBe(200);
  });

  it('the customer signs in once the window has slid past the failures', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 10);
    expect((await client.login(address)).status).toBe(429);

    await rewindRateLimits(conn.client, 15 * 60 + 1);

    expect((await client.login(address)).status).toBe(200);
  });

  it('slides rather than resets: old failures drop out one by one', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 5);
    await rewindRateLimits(conn.client, 10 * 60); // those 5 are now 10 minutes old
    await failTimes(address, 5); // 10 failures in the last 15 minutes
    expect((await client.login(address)).status).toBe(429);

    await rewindRateLimits(conn.client, 5 * 60 + 1); // the first 5 are now past 15 minutes

    expect((await client.login(address)).status).toBe(200);
  });

  it('Retry-After says when the oldest failure leaves the window', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 10);
    await rewindRateLimits(conn.client, 10 * 60);

    const wait = Number((await client.login(address)).headers.get('Retry-After'));

    expect(wait).toBeGreaterThan(4 * 60);
    expect(wait).toBeLessThanOrEqual(5 * 60);
  });

  it('20 failures from one IP across many emails throttle that IP only; it recovers after the window', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    for (let i = 0; i < 20; i++) {
      expect((await client.login(newEmail('guess'), WRONG, { ip: '198.51.100.20' })).status).toBe(
        401,
      );
    }

    expect((await client.login(address, PASSWORD, { ip: '198.51.100.20' })).status).toBe(429);
    expect((await client.login(address, PASSWORD, { ip: '198.51.100.21' })).status).toBe(200);
    await rewindRateLimits(conn.client, 15 * 60 + 1);
    expect((await client.login(address, PASSWORD, { ip: '198.51.100.20' })).status).toBe(200);
  });

  it('a success clears that email’s failures on that network', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await failTimes(address, 9);
    expect((await client.login(address)).status).toBe(200);
    await failTimes(address, 9);

    expect((await client.login(address)).status).toBe(200);
  });

  it('25 tries sent at once get no more than 10 password checks', async () => {
    const { email: address } = await verifiedCustomer(client, email);

    const statuses = (
      await Promise.all(Array.from({ length: 25 }, () => client.login(address, WRONG)))
    ).map((res) => res.status);

    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });
});

describe('Google sign-in', () => {
  it('a new Google user: signed in, Google names offered as prefill, profile still to complete', async () => {
    const address = newEmail('google');

    const res = await client.google(
      google.token({ email: address, givenName: 'Ada', familyName: 'Obi' }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      user: {
        email: address,
        emailVerified: true,
        firstName: null,
        lastName: null,
        providers: ['google'],
        prefill: { firstName: 'Ada', lastName: 'Obi' },
        profile: { complete: false, nextStep: 'complete_profile' },
      },
    });
    expect(customerCookie(res)).toContain(`${CUSTOMER_COOKIE}=`);
    expect(email.sent).toHaveLength(0);
  });

  it('a Google account with no family name gets a null lastName in prefill', async () => {
    const res = await client.google(
      google.token({ email: newEmail('google'), givenName: 'Ada', familyName: null }),
    );
    expect(((await res.json()) as { user: { prefill: unknown } }).user.prefill).toEqual({
      firstName: 'Ada',
      lastName: null,
    });
  });

  it('refuses a Google email that Google has not verified, and creates nobody', async () => {
    const address = newEmail('google');

    const res = await client.google(google.token({ email: address, emailVerified: false }));

    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('INVALID_ID_TOKEN');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await userIdOf(address)).toBeUndefined();
  });

  it('refuses a token Google does not vouch for', async () => {
    const res = await client.google('not-a-real-token');
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('INVALID_ID_TOKEN');
  });

  it('the same Google account twice is the same customer', async () => {
    const address = newEmail('google');
    const a = (await (await client.google(google.token({ email: address }))).json()) as {
      user: { id: string };
    };
    const b = (await (await client.google(google.token({ email: address }))).json()) as {
      user: { id: string };
    };
    expect(b.user.id).toBe(a.user.id);
    expect(await count('select 1 from users where email = $1', [address])).toBe(1);
  });

  it('a verified password account and Google on the same email are one account; the password still works', async () => {
    const { email: address, id } = await verifiedCustomer(client, email);

    const res = await client.google(google.token({ email: address }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { id: string; providers: string[] } };
    expect(body.user.id).toBe(id);
    expect([...body.user.providers].sort()).toEqual(['google', 'password']);
    expect((await client.login(address)).status).toBe(200);
  });

  it('never links to an unverified password account: Google takes the email over and that password stops working', async () => {
    // Someone signed up with this address and a password, but never proved they own it.
    const address = newEmail();
    await client.signup(address, 'Squatter#2026');

    const res = await client.google(google.token({ email: address }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { providers: string[]; emailVerified: boolean } };
    expect(body.user.providers).toEqual(['google']);
    expect(body.user.emailVerified).toBe(true);
    expect((await client.login(address, 'Squatter#2026')).status).not.toBe(200);
    expect(await count('select 1 from users where email = $1', [address])).toBe(1);
  });

  it('needs our own origin (CSRF)', async () => {
    const res = await client.google(google.token({ email: newEmail('google') }), {
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });

  it('a missing GOOGLE_CLIENT_ID breaks only Google sign-in', async () => {
    const noGoogle = customerClient({ email, google }, { GOOGLE_CLIENT_ID: '' });

    const { cookie, email: address } = await verifiedCustomer(noGoogle, email);
    expect((await noGoogle.me(cookie)).status).toBe(200);
    expect((await noGoogle.login(address)).status).toBe(200);
    expect((await noGoogle.forgotPassword(address)).status).toBe(200);

    const res = await noGoogle.google(google.token({ email: newEmail('google') }));
    expect(res.status).toBe(500);
    expect(await count('select 1 from user_accounts where provider_id = $1', ['google'])).toBe(0);
  });
});

describe('forgot and reset password', () => {
  it('always answers 200; only a password account gets a code', async () => {
    const { email: withPassword } = await verifiedCustomer(client, email);
    const googleOnly = newEmail('google');
    await client.google(google.token({ email: googleOnly }));
    const unknown = newEmail();

    const answers = [];
    for (const address of [withPassword, googleOnly, unknown]) {
      const res = await client.forgotPassword(address);
      expect(res.status).toBe(200);
      answers.push(await res.json());
    }

    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(email.lastCode(withPassword, 'reset_password')).toMatch(/^\d{6}$/);
    expect(email.sentTo(googleOnly)).toHaveLength(0);
    expect(email.sentTo(unknown)).toHaveLength(0);
  });

  it('the code sets a new password and ends every session; the old password stops working', async () => {
    const { email: address, cookie } = await verifiedCustomer(client, email);
    await client.forgotPassword(address);

    const res = await client.resetPassword(address, email.lastCode(address, 'reset_password'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'password_reset' });
    expect((await client.me(cookie)).status).toBe(401);
    expect((await client.login(address, PASSWORD)).status).toBe(401);
    expect((await client.login(address, NEW_PASSWORD)).status).toBe(200);
  });

  it('a wrong reset code is CODE_INVALID, then CODE_LOCKED after 3 tries; the password is unchanged', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await client.forgotPassword(address);
    const code = email.lastCode(address, 'reset_password');

    for (let i = 0; i < 3; i++) await client.resetPassword(address, wrongCode(code));
    const res = await client.resetPassword(address, code);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_LOCKED');
    expect((await client.login(address, PASSWORD)).status).toBe(200);
  });

  it('a new password that breaks the rules is a 422 on newPassword, and the code still works', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await client.forgotPassword(address);
    const code = email.lastCode(address, 'reset_password');

    const weak = await client.resetPassword(address, code, 'weak');
    expect(weak.status).toBe(422);
    expect((await errorOf(weak)).field).toBe('newPassword');

    expect((await client.resetPassword(address, code)).status).toBe(200);
  });

  it('an email-verification code cannot reset a password', async () => {
    const address = newEmail();
    await client.signup(address);
    const verifyCode = email.lastCode(address);

    const res = await client.resetPassword(address, verifyCode);

    expect(res.status).toBe(400);
  });

  it('a second request within 45 seconds is RATE_LIMITED, and sends nothing', async () => {
    const { email: address } = await verifiedCustomer(client, email);
    await client.forgotPassword(address);

    const res = await client.forgotPassword(address);

    expect(res.status).toBe(429);
    expect(email.sentTo(address).filter((m) => m.purpose === 'reset_password')).toHaveLength(1);
  });
});

describe('two-step reset: check the code, then set the password with a token', () => {
  /** A verified customer with a live reset code. */
  const withResetCode = async () => {
    const customer = await verifiedCustomer(client, email);
    await client.forgotPassword(customer.email);
    return { ...customer, code: email.lastCode(customer.email, 'reset_password') };
  };
  const tokenOf = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { resetToken: string }).resetToken;
  };
  const passwordIsUnchanged = async (address: string) =>
    expect((await client.login(address, PASSWORD)).status).toBe(200);

  it('the right code gives a short-lived token and changes nothing yet', async () => {
    const { email: address, code, cookie } = await withResetCode();

    const res = await client.verifyResetCode(address, code);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { resetToken: string; expiresInSeconds: number };
    expect(body.expiresInSeconds).toBe(600);
    expect(body.resetToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await client.me(cookie)).status).toBe(200);
    await passwordIsUnchanged(address);
  });

  it('stores the token only as a hash', async () => {
    const { email: address, code } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));

    const { rows } = await conn.client.query<{ value: string }>(
      'select value from user_verifications',
    );

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.value).not.toContain(token);
  });

  it('the code is used up: it no longer resets the password by itself', async () => {
    const { email: address, code } = await withResetCode();
    await tokenOf(await client.verifyResetCode(address, code));

    expect((await client.verifyResetCode(address, code)).status).toBe(400);
    const direct = await client.resetPassword(address, code);
    expect(direct.status).toBe(400);
    expect((await errorOf(direct)).code).toBe('CODE_INVALID');
  });

  it('the token sets the new password and ends every session', async () => {
    const { email: address, code, cookie } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));

    const res = await client.resetPasswordWithToken(address, token);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'password_reset' });
    expect((await client.me(cookie)).status).toBe(401);
    expect((await client.login(address, PASSWORD)).status).toBe(401);
    expect((await client.login(address, NEW_PASSWORD)).status).toBe(200);
  });

  it('a token works once', async () => {
    const { email: address, code } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));
    expect((await client.resetPasswordWithToken(address, token)).status).toBe(200);

    const again = await client.resetPasswordWithToken(address, token, 'Other#Pass99');

    expect(again.status).toBe(400);
    expect(await errorOf(again)).toMatchObject({
      code: 'RESET_TOKEN_INVALID',
      field: 'resetToken',
    });
    expect((await client.login(address, NEW_PASSWORD)).status).toBe(200);
  });

  it('the same token sent twice at once resets once', async () => {
    const { email: address, code } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));

    const results = await Promise.all([
      client.resetPasswordWithToken(address, token, NEW_PASSWORD),
      client.resetPasswordWithToken(address, token, 'Other#Pass99'),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });

  it('the right code checked twice at once gives one token', async () => {
    const { email: address, code } = await withResetCode();

    const results = await Promise.all([
      client.verifyResetCode(address, code),
      client.verifyResetCode(address, code),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });

  it('an expired token is RESET_TOKEN_INVALID, and the password is unchanged', async () => {
    const { email: address, code } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));
    await expireCodes();

    const res = await client.resetPasswordWithToken(address, token);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('RESET_TOKEN_INVALID');
    await passwordIsUnchanged(address);
  });

  it("a token works only for its own email, and a wrong try doesn't spend it", async () => {
    const mine = await withResetCode();
    const other = await verifiedCustomer(client, email);
    const token = await tokenOf(await client.verifyResetCode(mine.email, mine.code));

    const res = await client.resetPasswordWithToken(other.email, token);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('RESET_TOKEN_INVALID');
    await passwordIsUnchanged(other.email);
    expect((await client.resetPasswordWithToken(mine.email, token)).status).toBe(200);
  });

  it('a made-up token is RESET_TOKEN_INVALID', async () => {
    const { email: address } = await withResetCode();

    const res = await client.resetPasswordWithToken(address, 'x'.repeat(43));

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('RESET_TOKEN_INVALID');
  });

  it('asking for a new code cancels an earlier token', async () => {
    const { email: address, code } = await withResetCode();
    const token = await tokenOf(await client.verifyResetCode(address, code));
    await passResendWait();
    await client.forgotPassword(address);

    const res = await client.resetPasswordWithToken(address, token);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('RESET_TOKEN_INVALID');
    await passwordIsUnchanged(address);
  });

  it('a wrong code is CODE_INVALID on field code', async () => {
    const { email: address, code } = await withResetCode();

    const res = await client.verifyResetCode(address, wrongCode(code));

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'CODE_INVALID', field: 'code' });
  });

  it('wrong codes here share the 3 tries with reset-password: no extra guesses', async () => {
    const { email: address, code } = await withResetCode();
    await client.verifyResetCode(address, wrongCode(code));
    await client.verifyResetCode(address, wrongCode(code));
    await client.resetPassword(address, wrongCode(code));

    const res = await client.verifyResetCode(address, code);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_LOCKED');
    expect((await client.resetPassword(address, code)).status).toBe(400);
    await passwordIsUnchanged(address);
  });

  it('an expired code is CODE_EXPIRED', async () => {
    const { email: address, code } = await withResetCode();
    await expireCodes();

    const res = await client.verifyResetCode(address, code);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_EXPIRED');
  });

  it('an unknown email answers like a wrong code', async () => {
    const res = await client.verifyResetCode(newEmail(), '123456');

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'CODE_INVALID', field: 'code' });
  });

  it('an email-verification code is not a reset code', async () => {
    const address = newEmail();
    await client.signup(address);

    const res = await client.verifyResetCode(address, email.lastCode(address));

    expect(res.status).toBe(400);
  });

  it('counts toward the per-IP cap on code checks', async () => {
    const ATTACKER = '198.51.100.9';
    for (let i = 0; i < 30; i++) {
      await client.verifyResetCode(newEmail(), '000000', { ip: ATTACKER });
    }
    const { email: address, code } = await withResetCode();

    const res = await client.verifyResetCode(address, code, { ip: ATTACKER });

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
  });

  it('a badly formed code or email is a VALIDATION_ERROR', async () => {
    const shortCode = await client.verifyResetCode(newEmail(), '123');
    expect(shortCode.status).toBe(422);
    expect((await errorOf(shortCode)).field).toBe('code');

    const badEmail = await client.verifyResetCode('not-an-email', '123456');
    expect(badEmail.status).toBe(422);
    expect((await errorOf(badEmail)).field).toBe('email');
  });

  it('reset-password takes a code or a token, not both and not neither', async () => {
    const { email: address, code } = await withResetCode();

    const both = await client.call('POST', '/auth/reset-password', {
      body: { email: address, code, resetToken: 'x'.repeat(43), newPassword: NEW_PASSWORD },
    });
    const neither = await client.call('POST', '/auth/reset-password', {
      body: { email: address, newPassword: NEW_PASSWORD },
    });

    expect(both.status).toBe(422);
    expect(neither.status).toBe(422);
    await passwordIsUnchanged(address);
  });

  it('needs our own origin (CSRF)', async () => {
    const res = await client.verifyResetCode(newEmail(), '123456', {
      origin: 'https://evil.example',
    });

    expect(res.status).toBe(403);
  });
});

describe('clean-up of expired codes and reset tokens', () => {
  it('deletes expired codes and tokens, keeps live ones, and is safe to run twice', async () => {
    // Expired: one reset token and one sign-up code. Live: one reset code. (Better Auth also drops
    // expired rows when it next looks a code up, so nothing calls it between expiring and cleaning.)
    const withToken = await verifiedCustomer(client, email);
    await client.forgotPassword(withToken.email);
    await tokenOfVerified(withToken.email);
    await client.signup(newEmail());
    const live = await verifiedCustomer(client, email);
    await client.forgotPassword(live.email);
    const liveCode = email.lastCode(live.email, 'reset_password');
    await conn.client.query(
      `update user_verifications set expires_at = now() - interval '1 second'
        where identifier <> $1`,
      [`forget-password-otp-${live.email}`],
    );

    expect(await cleanUpExpiredCodes(conn.db)).toBe(2);
    expect(await cleanUpExpiredCodes(conn.db)).toBe(0);

    expect(await count('select 1 from user_verifications')).toBe(1);
    expect((await client.verifyResetCode(live.email, liveCode)).status).toBe(200);
  });

  /** Swaps the live reset code for a token. */
  const tokenOfVerified = async (address: string) => {
    const res = await client.verifyResetCode(address, email.lastCode(address, 'reset_password'));
    expect(res.status).toBe(200);
  };
});

describe('logout and sessions', () => {
  it('logout ends the session and clears the cookie; the old cookie stops working', async () => {
    const { cookie } = await verifiedCustomer(client, email);

    const res = await client.logout(cookie);

    expect(res.status).toBe(204);
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith(`${CUSTOMER_COOKIE}=`));
    expect(cleared?.toLowerCase()).toContain('max-age=0');
    expect((await client.me(cookie)).status).toBe(401);
  });

  it('logout needs our own origin (CSRF)', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    expect((await client.logout(cookie, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await client.me(cookie)).status).toBe(200);
  });

  it('a session used after a day is renewed to 30 days from then', async () => {
    const { cookie, id } = await verifiedCustomer(client, email);
    await conn.client.query(
      `update user_sessions set expires_at = now() + interval '29 days',
         updated_at = now() - interval '1 day 1 minute' where user_id = $1`,
      [id],
    );

    expect((await client.me(cookie)).status).toBe(200);

    const { rows } = await conn.client.query<{ days: number }>(
      `select (extract(epoch from (expires_at - now())) / 86400)::float8 as days
         from user_sessions where user_id = $1`,
      [id],
    );
    expect(rows[0]!.days).toBeGreaterThan(29.9);
  });

  it('an expired session is refused', async () => {
    const { cookie, id } = await verifiedCustomer(client, email);
    await conn.client.query(
      `update user_sessions set expires_at = now() - interval '1 second' where user_id = $1`,
      [id],
    );
    expect((await client.me(cookie)).status).toBe(401);
  });

  it('a customer cookie is not a staff session, and a forged cookie is UNAUTHENTICATED', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    const staff = staffClient();

    expect((await staff.call('GET', '/staff/me', { cookie })).status).toBe(401);
    const [name, value] = cookie.split('=') as [string, string];
    // Always a different first character: a token that already starts with x would stay valid.
    const forged = `${value.startsWith('x') ? 'y' : 'x'}${value.slice(1)}`;
    expect((await client.me(`${name}=${forged}`)).status).toBe(401);
  });

  it('session IPs are not stored', async () => {
    const { id } = await verifiedCustomer(client, email);
    const { rows } = await conn.client.query<{ ip_address: string | null }>(
      'select ip_address from user_sessions where user_id = $1',
      [id],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.ip_address ?? '').toBe('');
  });
});

describe('GET and PATCH /me', () => {
  it('needs a session', async () => {
    const res = await client.call('GET', '/me');
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('UNAUTHENTICATED');
  });

  it('a new customer must still give names and a phone', async () => {
    const { cookie } = await verifiedCustomer(client, email);

    const res = await client.me(cookie);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      firstName: null,
      lastName: null,
      phone: null,
      phoneVerified: false,
      referralCodeSet: false,
      profile: {
        complete: false,
        missing: ['firstName', 'lastName', 'phone'],
        nextStep: 'complete_profile',
      },
    });
  });

  it('names and a phone complete the profile; the phone is stored as +234 and is not verified yet', async () => {
    const { cookie, id } = await verifiedCustomer(client, email);

    const res = await client.updateMe(cookie, {
      firstName: '  Ada ',
      lastName: "O'Brien-Obi",
      phone: '0803 123 4567',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      firstName: 'Ada',
      lastName: "O'Brien-Obi",
      phone: '+2348031234567',
      phoneVerified: false,
      profile: { complete: true, missing: [], nextStep: 'none' },
    });
    const { rows } = await conn.client.query('select phone from users where id = $1', [id]);
    expect(rows[0].phone).toBe('+2348031234567');
  });

  it('with REQUIRE_PHONE_VERIFIED=true, an unverified phone leaves the profile at verify_phone', async () => {
    const strict = customerClient({ email, google }, { REQUIRE_PHONE_VERIFIED: 'true' });
    const { cookie } = await verifiedCustomer(strict, email);

    const res = await strict.updateMe(cookie, {
      firstName: 'Ada',
      lastName: 'Obi',
      phone: '08031234567',
    });

    expect(await res.json()).toMatchObject({
      phoneVerified: false,
      profile: { complete: false, missing: ['phoneVerified'], nextStep: 'verify_phone' },
    });
  });

  it('fields can be sent one at a time', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    await client.updateMe(cookie, { firstName: 'Ada' });
    const res = await client.updateMe(cookie, { lastName: 'Obi' });
    expect(await res.json()).toMatchObject({
      firstName: 'Ada',
      lastName: 'Obi',
      profile: { complete: false, missing: ['phone'] },
    });
  });

  it.each(['0803123456', '08031234567890', '+1 415 555 0100', '0123456789', 'phone'])(
    'refuses %s as a phone: 422 INVALID_PHONE on phone',
    async (phone) => {
      const { cookie } = await verifiedCustomer(client, email);
      const res = await client.updateMe(cookie, { phone });
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({ code: 'INVALID_PHONE', field: 'phone' });
    },
  );

  it.each([
    ['empty after trimming', { firstName: '   ' }, 'firstName'],
    ['longer than 50 characters', { lastName: 'A'.repeat(51) }, 'lastName'],
    ['digits in a name', { firstName: 'Ada2' }, 'firstName'],
    ['markup in a name', { lastName: '<script>' }, 'lastName'],
    ['an empty change', {}, null],
    ['an unknown field', { email: 'new@esweet.test' }, null],
  ])('refuses %s with 422', async (_label, body, field) => {
    const { cookie } = await verifiedCustomer(client, email);
    const res = await client.updateMe(cookie, body);
    expect(res.status).toBe(422);
    if (field) expect((await errorOf(res)).field).toBe(field);
  });

  it('accepts names in any language', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    const res = await client.updateMe(cookie, { firstName: 'Ọlámidé', lastName: 'Adébáyọ̀' });
    expect(res.status).toBe(200);
  });

  it('two customers may save the same unverified phone', async () => {
    const a = await verifiedCustomer(client, email);
    const b = await verifiedCustomer(client, email);
    expect((await client.updateMe(a.cookie, { phone: '08031234567' })).status).toBe(200);
    expect((await client.updateMe(b.cookie, { phone: '+2348031234567' })).status).toBe(200);
  });

  it('a phone verified on another account is PHONE_TAKEN', async () => {
    const owner = await verifiedCustomer(client, email);
    await client.updateMe(owner.cookie, { phone: '08031234567' });
    await conn.client.query('update users set phone_verified_at = now() where id = $1', [owner.id]);
    const other = await verifiedCustomer(client, email);

    const res = await client.updateMe(other.cookie, { phone: '0803 123 4567' });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'PHONE_TAKEN', field: 'phone' });
  });

  it('every customer gets their own referral code, shaped ABC-12X', async () => {
    const a = await completeCustomer();
    const b = await completeCustomer();
    expect(a.myReferralCode).toMatch(/^[A-Z]{3}-[0-9]{2}[A-Z]$/);
    expect(b.myReferralCode).not.toBe(a.myReferralCode);
  });

  it("another customer's code is accepted, whatever its case, and can be set once", async () => {
    const referrer = await completeCustomer();
    const { cookie } = await verifiedCustomer(client, email);

    const first = await client.updateMe(cookie, {
      referralCode: referrer.myReferralCode.toLowerCase(),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ referralCodeSet: true });

    const second = await client.updateMe(cookie, { referralCode: referrer.myReferralCode });
    expect(second.status).toBe(409);
    expect(await errorOf(second)).toMatchObject({
      code: 'REFERRAL_CODE_LOCKED',
      field: 'referralCode',
    });
  });

  it.each(['ZZZ-99Z', 'not a code', 'ABC12X'])(
    'an unknown or malformed referral code (%j) is REFERRAL_CODE_INVALID, and nothing is recorded',
    async (code) => {
      const { cookie } = await verifiedCustomer(client, email);

      const res = await client.updateMe(cookie, { referralCode: code });

      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({
        code: 'REFERRAL_CODE_INVALID',
        field: 'referralCode',
      });
      expect(await (await client.me(cookie)).json()).toMatchObject({ referralCodeSet: false });
    },
  );

  it('your own referral code is REFERRAL_CODE_INVALID (no self-referral)', async () => {
    const me = await completeCustomer();

    const res = await client.updateMe(me.cookie, { referralCode: me.myReferralCode });

    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'REFERRAL_CODE_INVALID',
      field: 'referralCode',
    });
    expect(await (await client.me(me.cookie)).json()).toMatchObject({ referralCodeSet: false });
  });

  it('a rejected referral code rejects the whole change', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    const res = await client.updateMe(cookie, { firstName: 'Ada', referralCode: 'ZZZ-99Z' });
    expect(res.status).toBe(422);
    expect(await (await client.me(cookie)).json()).toMatchObject({ firstName: null });
  });

  it('PATCH needs our own origin (CSRF)', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    const res = await client.call('PATCH', '/me', {
      cookie,
      body: { firstName: 'Ada' },
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });
});

describe('same-origin check on customer routes', () => {
  it('a preview deployment works end to end on its own host', async () => {
    const opts = { origin: PREVIEW_ORIGIN, site: PREVIEW_ORIGIN };
    const address = newEmail();
    expect((await client.signup(address, PASSWORD, opts)).status).toBe(200);
    const res = await client.verifyEmail(address, email.lastCode(address), opts);
    expect(res.status).toBe(200);
    expect((await client.logout(customerCookie(res), opts)).status).toBe(204);
  });

  it("a preview's Origin is refused on the main site", async () => {
    const res = await client.signup(newEmail(), PASSWORD, { origin: PREVIEW_ORIGIN });
    expect(res.status).toBe(403);
  });

  it('a POST or PATCH with no Origin is refused, even with Sec-Fetch-Site same-origin', async () => {
    const { cookie, email: address } = await verifiedCustomer(client, email);
    const noOrigin = { origin: null, secFetchSite: 'same-origin' };

    expect((await client.login(address, PASSWORD, noOrigin)).status).toBe(403);
    expect(
      (await client.call('PATCH', '/me', { cookie, body: { firstName: 'Ada' }, ...noOrigin }))
        .status,
    ).toBe(403);
    expect((await client.logout(cookie, noOrigin)).status).toBe(403);
    expect((await client.me(cookie)).status).toBe(200);
  });

  it('GET needs no Origin', async () => {
    const { cookie } = await verifiedCustomer(client, email);
    expect(
      (await client.call('GET', '/me', { cookie, origin: null, secFetchSite: null })).status,
    ).toBe(200);
  });

  it('the site origin itself is listed and works', async () => {
    expect((await client.resendCode(newEmail(), { origin: ORIGIN })).status).toBe(200);
  });
});

describe('nothing personal or secret reaches the logs', () => {
  /** Runs fn with every console method captured; returns everything written, as one string. */
  const captureLogs = async (fn: () => Promise<void>): Promise<string> => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
        );
      }),
    );
    try {
      await fn();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return lines.join('\n');
  };

  it('a whole journey logs no email, phone, password, code, cookie, token or referral code', async () => {
    const secrets: string[] = [];
    const logs = await captureLogs(async () => {
      const address = newEmail();
      secrets.push(address, PASSWORD, NEW_PASSWORD);
      const signedUp = await client.signup(address);
      secrets.push(signedUp.headers.getSetCookie()[0]!.split(';')[0]!.split('=')[1]!);
      const code = email.lastCode(address);
      secrets.push(code);
      await client.verifyEmail(address, wrongCode(code));
      const verified = await client.verifyEmail(address, code);
      const cookie = customerCookie(verified);
      secrets.push(cookie.split('=')[1]!, decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!);
      await client.updateMe(cookie, {
        firstName: 'Adaeze',
        lastName: 'Okonkwo',
        phone: '0803 123 4567',
      });
      secrets.push(
        'Adaeze',
        'Okonkwo',
        '08031234567',
        '8031234567',
        '+2348031234567',
        '0803 123 4567',
      );
      secrets.push(await ownReferralCode(address));
      await client.login(address, WRONG);
      await client.login(address, PASSWORD);
      await client.forgotPassword(address);
      const resetCode = email.lastCode(address, 'reset_password');
      secrets.push(resetCode);
      await client.resetPassword(address, resetCode, NEW_PASSWORD);
      const idToken = google.token({ email: newEmail('google') });
      secrets.push(idToken);
      await client.google(idToken);
      await client.logout(cookie);
    });

    for (const secret of secrets) expect(logs, `logs contain ${secret}`).not.toContain(secret);
  });

  it('no request body reaches the logs, nested values included, on refused and failed requests', async () => {
    const MARKER = 'BODY-MARKER-7f3a';
    const logs = await captureLogs(async () => {
      // Unknown and nested fields are refused (422)...
      await client.call('POST', '/auth/signup', {
        body: { email: newEmail(), password: PASSWORD, extra: { deep: { value: MARKER } } },
      });
      // ...malformed values too...
      await client.call('POST', '/auth/login', { body: { email: MARKER, password: [MARKER] } });
      // ...and a failing provider gives a 503 without the body either.
      email.failNext = true;
      await client.call('POST', '/auth/signup', {
        body: { email: `${MARKER}@esweet.test`, password: PASSWORD },
      });
    });

    expect(logs).not.toContain(MARKER);
  });

  it('a Cookie or Authorization header never reaches the logs', async () => {
    const logs = await captureLogs(async () => {
      await client.call('GET', '/me', { cookie: '__Host-esweet_session=COOKIE-MARKER-91' });
    });
    expect(logs).not.toContain('COOKIE-MARKER-91');
  });
});
