import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanUpCustomerCounters } from '../../src/modules/identity';
import { connect, type Connection } from './harness';
import {
  FakeEmail,
  FakeGoogle,
  FakeSms,
  customerClient,
  errorOf,
  resetCustomerTables,
  rewindRateLimits,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';

// Commits for real through the app; every test starts from empty customer tables.
let conn: Connection;
let email: FakeEmail;
let sms: FakeSms;
let client: CustomerClient;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  email = new FakeEmail();
  sms = new FakeSms();
  client = customerClient({ email, google: new FakeGoogle(), sms });
});
afterAll(async () => {
  if (conn) await resetCustomerTables(conn.client);
  await conn?.end();
});

const PHONE = '+2348031234567';
const OTHER_PHONE = '+2348059876543';

/** A signed-in customer with names and an unverified phone (08031234567 unless given). */
const customerWithPhone = async (phone = '0803 123 4567', c: CustomerClient = client) => {
  const who = await verifiedCustomer(c, email);
  const res = await c.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone });
  expect(res.status).toBe(200);
  return who;
};

const me = async (cookie: string, c: CustomerClient = client) =>
  (await (await c.me(cookie)).json()) as {
    phone: string | null;
    phoneVerified: boolean;
    profile: { complete: boolean; nextStep: string };
  };

/** Lets the 45-second resend wait pass. */
const passResendWait = () => rewindRateLimits(conn.client, 46);
const expireCodes = () =>
  conn.client.query(`update phone_codes set expires_at = now() - interval '1 second'`);
const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

describe('POST /me/phone/send-code', () => {
  it('needs a session', async () => {
    const res = await client.call('POST', '/me/phone/send-code');
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('UNAUTHENTICATED');
  });

  it('needs our own origin (CSRF)', async () => {
    const { cookie } = await customerWithPhone();
    const res = await client.sendPhoneCode(cookie, {
      origin: 'https://evil.test',
      secFetchSite: 'cross-site',
    });
    expect(res.status).toBe(403);
    expect(sms.sent).toHaveLength(0);
  });

  it('texts a 6-digit code to the profile phone, lasting 10 minutes, and says when to resend', async () => {
    const { cookie } = await customerWithPhone();

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'code_sent', resendAvailableInSeconds: 45 });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]).toMatchObject({ to: PHONE, expiresInMinutes: 10 });
    expect(sms.lastCode(PHONE)).toMatch(/^\d{6}$/);
  });

  it('stores the code only as a hash', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);

    const { rows } = await conn.client.query<{ code_hash: string }>(
      'select code_hash from phone_codes',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).not.toContain(code);
  });

  it('PHONE_REQUIRED when the profile has no phone yet, and sends nothing', async () => {
    const { cookie } = await verifiedCustomer(client, email);

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'PHONE_REQUIRED', field: 'phone' });
    expect(sms.sent).toHaveLength(0);
  });

  it('PHONE_ALREADY_VERIFIED once verified, and sends nothing', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    expect((await client.verifyPhone(cookie, sms.lastCode(PHONE))).status).toBe(200);
    await passResendWait();

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'PHONE_ALREADY_VERIFIED', field: 'phone' });
    expect(sms.sent).toHaveLength(1);
  });

  it('PHONE_TAKEN when another account has verified the number since it was set', async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone();
    await client.sendPhoneCode(first.cookie);
    expect((await client.verifyPhone(first.cookie, sms.lastCode(PHONE))).status).toBe(200);

    const res = await client.sendPhoneCode(second.cookie);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'PHONE_TAKEN', field: 'phone' });
    expect(sms.sent).toHaveLength(1);
  });

  it('within 45 seconds: 429 with Retry-After, and nothing is sent', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe('RATE_LIMITED');
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(45);
    expect(sms.sent).toHaveLength(1);
  });

  it('after 45 seconds: a new code, and the old one stops working', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const old = sms.lastCode(PHONE);
    await passResendWait();

    expect((await client.sendPhoneCode(cookie)).status).toBe(200);
    const fresh = sms.lastCode(PHONE);
    // A new random code can repeat the old one (1 in a million); only test when they differ.
    if (fresh !== old) {
      expect((await client.verifyPhone(cookie, old)).status).toBe(400);
    }
    expect((await client.verifyPhone(cookie, fresh)).status).toBe(200);
  });

  it('a 6th code for one customer in an hour is refused, even after the 45-second wait', async () => {
    const { cookie } = await customerWithPhone();
    for (let i = 0; i < 5; i++) {
      expect((await client.sendPhoneCode(cookie)).status).toBe(200);
      await passResendWait();
    }

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(429);
    expect(sms.sent).toHaveLength(5);
    await rewindRateLimits(conn.client, 3601);
    expect((await client.sendPhoneCode(cookie)).status).toBe(200);
  });

  it('a 6th code to one number in an hour is refused, across accounts', async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone();
    for (const cookie of [first.cookie, first.cookie, first.cookie, second.cookie, second.cookie]) {
      expect((await client.sendPhoneCode(cookie)).status).toBe(200);
      await passResendWait();
    }

    const res = await client.sendPhoneCode(second.cookie);

    expect(res.status).toBe(429);
    expect(sms.sentTo(PHONE)).toHaveLength(5);
  });

  it('when the SMS provider is down: 503, and the code can be resent later', async () => {
    const { cookie } = await customerWithPhone();
    sms.failNext = true;

    const res = await client.sendPhoneCode(cookie);

    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('DEPENDENCY_UNAVAILABLE');
    await passResendWait();
    expect((await client.sendPhoneCode(cookie)).status).toBe(200);
    expect((await client.verifyPhone(cookie, sms.lastCode(PHONE))).status).toBe(200);
  });
});

describe('POST /me/phone/verify', () => {
  it('the right code verifies the phone and returns the customer', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);

    const res = await client.verifyPhone(cookie, sms.lastCode(PHONE));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ phone: PHONE, phoneVerified: true });
    expect((await me(cookie)).phoneVerified).toBe(true);
  });

  it('with REQUIRE_PHONE_VERIFIED=true, verifying completes the profile', async () => {
    const strict = customerClient(
      { email, google: new FakeGoogle(), sms },
      { REQUIRE_PHONE_VERIFIED: 'true' },
    );
    const { cookie } = await customerWithPhone(undefined, strict);
    expect((await me(cookie, strict)).profile).toMatchObject({
      complete: false,
      nextStep: 'verify_phone',
    });
    await strict.sendPhoneCode(cookie);

    await strict.verifyPhone(cookie, sms.lastCode(PHONE));

    expect((await me(cookie, strict)).profile).toMatchObject({ complete: true, nextStep: 'none' });
  });

  it('a code works once', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);
    expect((await client.verifyPhone(cookie, code)).status).toBe(200);

    const res = await client.verifyPhone(cookie, code);

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_INVALID');
  });

  it('with no code sent: CODE_INVALID', async () => {
    const { cookie } = await customerWithPhone();
    const res = await client.verifyPhone(cookie, '123456');
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'CODE_INVALID', field: 'code' });
  });

  it('a wrong code is CODE_INVALID; the 3rd wrong try locks it, and then even the right one fails', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);

    for (const expected of ['CODE_INVALID', 'CODE_INVALID', 'CODE_LOCKED']) {
      const res = await client.verifyPhone(cookie, wrongCode(code));
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatchObject({ code: expected, field: 'code' });
    }
    expect((await client.verifyPhone(cookie, code)).status).toBe(400);
    expect((await me(cookie)).phoneVerified).toBe(false);
  });

  it('a new code after a lock works', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);
    for (let i = 0; i < 3; i++) await client.verifyPhone(cookie, wrongCode(code));
    await passResendWait();

    await client.sendPhoneCode(cookie);

    expect((await client.verifyPhone(cookie, sms.lastCode(PHONE))).status).toBe(200);
  });

  it('an expired code is CODE_EXPIRED', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    await expireCodes();

    const res = await client.verifyPhone(cookie, sms.lastCode(PHONE));

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_EXPIRED');
    expect((await me(cookie)).phoneVerified).toBe(false);
  });

  it('a code stops working once the profile phone changes (CODE_EXPIRED)', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    expect((await client.updateMe(cookie, { phone: '0805 987 6543' })).status).toBe(200);

    const res = await client.verifyPhone(cookie, sms.lastCode(PHONE));

    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('CODE_EXPIRED');
    const after = await me(cookie);
    expect(after).toMatchObject({ phone: OTHER_PHONE, phoneVerified: false });
  });

  it('PHONE_TAKEN if another account verified the number in the meantime', async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone();
    await client.sendPhoneCode(first.cookie);
    const firstCode = sms.lastCode(PHONE);
    await client.sendPhoneCode(second.cookie);
    const secondCode = sms.lastCode(PHONE);
    expect((await client.verifyPhone(first.cookie, firstCode)).status).toBe(200);

    const res = await client.verifyPhone(second.cookie, secondCode);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'PHONE_TAKEN', field: 'phone' });
    expect((await me(second.cookie)).phoneVerified).toBe(false);
  });

  it('a code that is not 6 digits is a VALIDATION_ERROR on code', async () => {
    const { cookie } = await customerWithPhone();
    for (const code of ['12345', '1234567', 'abcdef']) {
      const res = await client.verifyPhone(cookie, code);
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'code' });
    }
  });

  it("one customer's code does not verify another's phone", async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone('0805 987 6543');
    await client.sendPhoneCode(first.cookie);

    const res = await client.verifyPhone(second.cookie, sms.lastCode(PHONE));

    expect(res.status).toBe(400);
    expect((await me(second.cookie)).phoneVerified).toBe(false);
  });

  it('PATCH /me cannot replace a verified number (USE_CHANGE_PHONE); the same number is a no-op', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    await client.verifyPhone(cookie, sms.lastCode(PHONE));

    const res = await client.updateMe(cookie, { firstName: 'Adaeze', phone: '0805 987 6543' });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'USE_CHANGE_PHONE', field: 'phone' });
    // All or nothing: the name in the same request is not saved either.
    expect(await me(cookie)).toMatchObject({ phone: PHONE, phoneVerified: true });
    const same = await client.updateMe(cookie, { phone: '+234 803 123 4567' });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ phone: PHONE, phoneVerified: true });
  });
});

describe('phone codes under concurrent requests', () => {
  it('5 wrong tries sent at once still lock the code after 3: the right code then fails', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => client.verifyPhone(cookie, wrongCode(code))),
    );

    expect(results.every((res) => res.status === 400)).toBe(true);
    expect((await client.verifyPhone(cookie, code)).status).toBe(400);
    expect((await me(cookie)).phoneVerified).toBe(false);
  });

  it('two customers verifying the same number at once: one gets it, the other PHONE_TAKEN', async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone();
    await client.sendPhoneCode(first.cookie);
    const firstCode = sms.lastCode(PHONE);
    await client.sendPhoneCode(second.cookie);
    const secondCode = sms.lastCode(PHONE);

    const results = await Promise.all([
      client.verifyPhone(first.cookie, firstCode),
      client.verifyPhone(second.cookie, secondCode),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    const loser = results.find((res) => res.status === 409)!;
    expect(await errorOf(loser)).toMatchObject({ code: 'PHONE_TAKEN', field: 'phone' });
    const { rows } = await conn.client.query<{ n: number }>(
      'select count(*)::int as n from users where phone = $1 and phone_verified_at is not null',
      [PHONE],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it('the right code sent twice at once works once: one 200, one 400', async () => {
    const { cookie } = await customerWithPhone();
    await client.sendPhoneCode(cookie);
    const code = sms.lastCode(PHONE);

    const results = await Promise.all([
      client.verifyPhone(cookie, code),
      client.verifyPhone(cookie, code),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });
});

describe('clean-up', () => {
  it('the daily customer clean-up removes expired phone codes and keeps live ones', async () => {
    const first = await customerWithPhone();
    const second = await customerWithPhone('0805 987 6543');
    await client.sendPhoneCode(first.cookie);
    await expireCodes();
    await client.sendPhoneCode(second.cookie);

    await cleanUpCustomerCounters(conn.db);

    const { rows } = await conn.client.query<{ phone: string }>('select phone from phone_codes');
    expect(rows.map((row) => row.phone)).toEqual([OTHER_PHONE]);
  });
});
