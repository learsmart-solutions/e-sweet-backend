import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connect, type Connection } from './harness';
import {
  FakeEmail,
  FakeGoogle,
  NEW_PASSWORD,
  PASSWORD,
  customerClient,
  customerCookie,
  errorOf,
  newEmail,
  resetCustomerTables,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';

// Commits for real through the app; every test starts from empty customer tables.
let conn: Connection;
let email: FakeEmail;
let google: FakeGoogle;
let client: CustomerClient;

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

type View = { providers: string[] };

const changePassword = (cookie: string, body: unknown, options: { origin?: string } = {}) =>
  client.call('POST', '/me/password', { cookie, body, ...options });
const disconnectGoogle = (cookie: string, options: { origin?: string } = {}) =>
  client.call('DELETE', '/me/identities/google', { cookie, ...options });
const providersOf = async (cookie: string) =>
  ((await (await client.me(cookie)).json()) as View).providers;

/** A new Google-only customer: signed in, no password. */
const googleOnly = async () => {
  const address = newEmail('google');
  const res = await client.google(google.token({ email: address }));
  expect(res.status).toBe(200);
  return { email: address, cookie: customerCookie(res) };
};

/** A second session for the same customer, as from another phone or browser. */
const secondSession = async (address: string, password = PASSWORD) => {
  const res = await client.login(address, password);
  expect(res.status).toBe(200);
  return customerCookie(res);
};

const WRONG = 'Wrong#Password1';

describe('POST /me/password: change', () => {
  it('needs a session', async () => {
    const res = await client.call('POST', '/me/password', {
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(res.status).toBe(401);
  });

  it('needs our own origin (CSRF)', async () => {
    const who = await verifiedCustomer(client, email);
    const res = await changePassword(
      who.cookie,
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      { origin: 'https://evil.test' },
    );
    expect(res.status).toBe(403);
    expect((await client.login(who.email, PASSWORD)).status).toBe(200);
  });

  it('the right current password sets the new one: old stops working, new works', async () => {
    const who = await verifiedCustomer(client, email);

    const res = await changePassword(who.cookie, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(((await res.json()) as View).providers).toEqual(['password']);
    expect((await client.login(who.email, PASSWORD)).status).toBe(401);
    expect((await client.login(who.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('ends every other session; this one stays signed in', async () => {
    const who = await verifiedCustomer(client, email);
    const other = await secondSession(who.email);
    expect((await client.me(other)).status).toBe(200);

    await changePassword(who.cookie, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    expect((await client.me(other)).status).toBe(401);
    expect((await client.me(who.cookie)).status).toBe(200);
  });

  it('a wrong current password is INVALID_CREDENTIALS on currentPassword, and nothing changes', async () => {
    const who = await verifiedCustomer(client, email);
    const other = await secondSession(who.email);

    const res = await changePassword(who.cookie, {
      currentPassword: WRONG,
      newPassword: NEW_PASSWORD,
    });

    expect(res.status).toBe(401);
    expect(await errorOf(res)).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      field: 'currentPassword',
    });
    expect((await client.me(other)).status).toBe(200);
    expect((await client.login(who.email, PASSWORD)).status).toBe(200);
  });

  it('an account with a password must send currentPassword', async () => {
    const who = await verifiedCustomer(client, email);

    const res = await changePassword(who.cookie, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'currentPassword',
    });
    expect((await client.login(who.email, PASSWORD)).status).toBe(200);
  });

  it.each(['short#A', 'nouppercase#1', 'NoSymbol123', 'Has Space#1'])(
    'a new password that breaks the rules (%s) is a 422 on newPassword',
    async (newPassword) => {
      const who = await verifiedCustomer(client, email);
      const res = await changePassword(who.cookie, { currentPassword: PASSWORD, newPassword });
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'newPassword' });
    },
  );

  it('wrong current passwords count toward the login throttle: the 11th try is refused', async () => {
    const who = await verifiedCustomer(client, email);
    for (let i = 0; i < 10; i++) {
      const res = await changePassword(who.cookie, {
        currentPassword: WRONG,
        newPassword: NEW_PASSWORD,
      });
      expect(res.status).toBe(401);
    }

    const res = await changePassword(who.cookie, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await client.login(who.email, PASSWORD)).status).toBe(429);
  });

  it('a pending password reset code stops working after a change', async () => {
    const who = await verifiedCustomer(client, email);
    await client.forgotPassword(who.email);
    const code = email.lastCode(who.email, 'reset_password');

    await changePassword(who.cookie, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    const res = await client.resetPassword(who.email, code, 'Another#Pass9');
    expect(res.status).toBe(400);
    expect((await client.login(who.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('a reset token taken out before the change stops working after it', async () => {
    const who = await verifiedCustomer(client, email);
    await client.forgotPassword(who.email);
    const verified = await client.verifyResetCode(
      who.email,
      email.lastCode(who.email, 'reset_password'),
    );
    expect(verified.status).toBe(200);
    const { resetToken } = (await verified.json()) as { resetToken: string };

    await changePassword(who.cookie, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    const res = await client.resetPasswordWithToken(who.email, resetToken, 'Another#Pass9');
    expect(res.status).toBe(400);
    expect((await client.login(who.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('stores the new password only as a hash', async () => {
    const who = await verifiedCustomer(client, email);
    await changePassword(who.cookie, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    const { rows } = await conn.client.query<{ password: string }>(
      `select a.password from user_accounts a join users u on u.id = a.user_id
        where u.email = $1 and a.provider_id = 'credential'`,
      [who.email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.password).toMatch(/^\$argon2id\$/);
    expect(rows[0]!.password).not.toContain(NEW_PASSWORD);
  });
});

describe('POST /me/password: set a first password on a Google-only account', () => {
  it('needs no current password; the customer can then sign in with either', async () => {
    const who = await googleOnly();
    expect(await providersOf(who.cookie)).toEqual(['google']);

    const res = await changePassword(who.cookie, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(((await res.json()) as View).providers).toEqual(['password', 'google']);
    expect((await client.login(who.email, NEW_PASSWORD)).status).toBe(200);
    const start = await client.call('POST', '/auth/start', { body: { email: who.email } });
    expect(await start.json()).toEqual({ next: 'enter_password' });
  });

  it('ends the other sessions here too', async () => {
    const who = await googleOnly();
    const other = customerCookie(await client.google(google.token({ email: who.email })));

    await changePassword(who.cookie, { newPassword: NEW_PASSWORD });

    expect((await client.me(other)).status).toBe(401);
    expect((await client.me(who.cookie)).status).toBe(200);
  });

  it('once set, a second call needs the current password', async () => {
    const who = await googleOnly();
    await changePassword(who.cookie, { newPassword: NEW_PASSWORD });

    const res = await changePassword(who.cookie, { newPassword: 'Another#Pass9' });

    expect(res.status).toBe(422);
    expect((await errorOf(res)).field).toBe('currentPassword');
  });
});

describe('DELETE /me/identities/google', () => {
  it('a Google-only account gets NEEDS_PASSWORD and keeps Google', async () => {
    const who = await googleOnly();

    const res = await disconnectGoogle(who.cookie);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('NEEDS_PASSWORD');
    expect(await providersOf(who.cookie)).toEqual(['google']);
  });

  it('with a password: Google is removed and the password still works', async () => {
    const who = await verifiedCustomer(client, email);
    expect((await client.google(google.token({ email: who.email }))).status).toBe(200);
    expect(await providersOf(who.cookie)).toEqual(['password', 'google']);

    const res = await disconnectGoogle(who.cookie);

    expect(res.status).toBe(200);
    expect(((await res.json()) as View).providers).toEqual(['password']);
    expect((await client.login(who.email, PASSWORD)).status).toBe(200);
  });

  it('after setting a password, a Google-only account can disconnect', async () => {
    const who = await googleOnly();
    await changePassword(who.cookie, { newPassword: NEW_PASSWORD });

    const res = await disconnectGoogle(who.cookie);

    expect(res.status).toBe(200);
    expect(((await res.json()) as View).providers).toEqual(['password']);
  });

  it('is safe to repeat: already disconnected answers the same', async () => {
    const who = await verifiedCustomer(client, email);
    expect((await disconnectGoogle(who.cookie)).status).toBe(200);
    expect((await disconnectGoogle(who.cookie)).status).toBe(200);
  });

  it('needs a session and our own origin', async () => {
    expect((await client.call('DELETE', '/me/identities/google')).status).toBe(401);
    const who = await verifiedCustomer(client, email);
    await client.google(google.token({ email: who.email }));
    expect((await disconnectGoogle(who.cookie, { origin: 'https://evil.test' })).status).toBe(403);
    expect(await providersOf(who.cookie)).toEqual(['password', 'google']);
  });

  it('today, signing in with the same Google account links it again (see the PR question)', async () => {
    const who = await verifiedCustomer(client, email);
    const token = google.token({ email: who.email });
    await client.google(token);
    await disconnectGoogle(who.cookie);

    expect((await client.google(google.token({ email: who.email }))).status).toBe(200);

    expect(await providersOf(who.cookie)).toEqual(['password', 'google']);
  });
});
