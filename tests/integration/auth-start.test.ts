import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connect, type Connection } from './harness';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  errorOf,
  newEmail,
  resetCustomerTables,
  rewindRateLimits,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';

/**
 * POST /api/auth/start: email-first sign-in. Tells the app which screen follows the email, before
 * any password is typed.
 */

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

const start = (address: string, options: { ip?: string; origin?: string | null } = {}) =>
  client.call('POST', '/auth/start', { body: { email: address }, ...options });

const nextFor = async (address: string) => {
  const res = await start(address);
  expect(res.status).toBe(200);
  return ((await res.json()) as { next: string }).next;
};

describe('POST /api/auth/start', () => {
  it('answers create_password for an email with no account, or one never verified', async () => {
    expect(await nextFor(newEmail())).toBe('create_password');
    const unverified = newEmail();
    expect((await client.signup(unverified)).status).toBe(200);
    expect(await nextFor(unverified)).toBe('create_password');
  });

  it('answers enter_password for a verified password account, also when Google is linked', async () => {
    const password = await verifiedCustomer(client, email);
    expect(await nextFor(password.email)).toBe('enter_password');
    expect((await client.google(google.token({ email: password.email }))).status).toBe(200);
    expect(await nextFor(password.email)).toBe('enter_password');
  });

  it('answers use_google for a Google-only account', async () => {
    const address = newEmail();
    expect((await client.google(google.token({ email: address }))).status).toBe(200);
    expect(await nextFor(address)).toBe('use_google');
  });

  it('treats case and spaces in the email as the same email', async () => {
    const who = await verifiedCustomer(client, email);
    expect(await nextFor(`  ${who.email.toUpperCase()} `)).toBe('enter_password');
  });

  it('writes nothing but its counters, and is never cached', async () => {
    const address = newEmail();
    const res = await start(address);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(
      (await conn.client.query('select 1 from users where email = $1', [address])).rowCount,
    ).toBe(0);
    expect(email.sent).toHaveLength(0);
  });

  it('refuses a request from another site (CSRF) and a malformed email', async () => {
    expect((await start(newEmail(), { origin: 'https://evil.example' })).status).toBe(403);
    const bad = await start('not-an-email');
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).field).toBe('email');
  });

  it('allows 20 an hour for one email, then 429 with Retry-After; the cap lifts after the hour', async () => {
    const address = newEmail();
    for (let i = 0; i < 20; i++) {
      expect((await start(address, { ip: `198.51.${i}.1` })).status).toBe(200);
    }
    const limited = await start(address, { ip: '198.51.100.1' });
    expect(limited.status).toBe(429);
    expect((await errorOf(limited)).code).toBe('RATE_LIMITED');
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);

    await rewindRateLimits(conn.client, 3601);
    expect((await start(address, { ip: '198.51.100.1' })).status).toBe(200);
  });

  it('allows 60 an hour from one IP network across emails; another network is not limited', async () => {
    for (let i = 0; i < 60; i++) {
      expect((await start(newEmail(), { ip: '203.0.113.77' })).status).toBe(200);
    }
    const limited = await start(newEmail(), { ip: '203.0.113.77' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).not.toBeNull();
    expect((await start(newEmail(), { ip: '192.0.2.10' })).status).toBe(200);
  });
});
