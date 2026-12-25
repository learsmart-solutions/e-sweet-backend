import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, type Connection } from './harness';
import {
  CUSTOMER_COOKIE,
  FakeEmail,
  FakeGoogle,
  PASSWORD,
  SIGNUP_COOKIE,
  customerClient,
  errorOf,
  newEmail,
  resetCustomerTables,
  rewindRateLimits,
  type CustomerClient,
} from './customer-app';

// The emailed code proves who owns the address, not who chose the password. So a sign-up can only
// be finished by the browser that started it, or one that knows its password.
let conn: Connection;
let email: FakeEmail;
let customer: CustomerClient;
let attacker: CustomerClient;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  email = new FakeEmail();
  const google = new FakeGoogle();
  customer = customerClient({ email, google });
  attacker = customerClient({ email, google });
});
afterAll(async () => {
  if (conn) await resetCustomerTables(conn.client);
  await conn?.end();
});

const ATTACKER_PASSWORD = 'Attacker#2026';
const passResendWait = () => rewindRateLimits(conn.client, 46);
const isVerified = async (address: string) =>
  (
    await conn.client.query<{ email_verified: boolean }>(
      'select email_verified from users where email = $1',
      [address],
    )
  ).rows[0]?.email_verified;
const cookieNamed = (res: Response, name: string) =>
  res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const expectRefused = async (res: Response) => {
  expect(res.status).toBe(400);
  expect((await errorOf(res)).code).toBe('SIGN_UP_AGAIN');
  expect(cookieNamed(res, CUSTOMER_COOKIE)).toBeUndefined();
};

describe('a sign-up is finished only by whoever started it', () => {
  it('someone signing up over a pending sign-up cannot get their password verified by the customer', async () => {
    const address = newEmail();
    await customer.signup(address, PASSWORD);
    await passResendWait();
    expect((await attacker.signup(address, ATTACKER_PASSWORD)).status).toBe(200);

    // The customer enters the newest code in their inbox, which is the attacker's sign-up.
    await expectRefused(await customer.verifyEmail(address, email.lastCode(address)));

    expect(await isVerified(address)).toBe(false);
    expect((await attacker.login(address, ATTACKER_PASSWORD)).status).not.toBe(200);
  });

  it('the customer can then sign up again and only their own password works', async () => {
    const address = newEmail();
    await customer.signup(address, PASSWORD);
    await passResendWait();
    await attacker.signup(address, ATTACKER_PASSWORD);
    await expectRefused(await customer.verifyEmail(address, email.lastCode(address)));
    await passResendWait();

    await customer.signup(address, PASSWORD);
    const res = await customer.verifyEmail(address, email.lastCode(address));

    expect(res.status).toBe(200);
    expect((await customer.login(address, PASSWORD)).status).toBe(200);
    expect((await attacker.login(address, ATTACKER_PASSWORD)).status).toBe(401);
  });

  it('a resent code does not help either: it still belongs to the newer sign-up', async () => {
    const address = newEmail();
    await customer.signup(address, PASSWORD);
    await passResendWait();
    await attacker.signup(address, ATTACKER_PASSWORD);
    await passResendWait();
    await customer.resendCode(address);

    await expectRefused(await customer.verifyEmail(address, email.lastCode(address)));
    expect(await isVerified(address)).toBe(false);
  });

  it.each([
    ['no sign-up cookie', undefined],
    ['a made-up sign-up cookie', `${SIGNUP_COOKIE}=${'a'.repeat(64)}`],
  ])('refuses the right code with %s', async (_label, cookie) => {
    const address = newEmail();
    await customer.signup(address);

    await expectRefused(await attacker.verifyEmail(address, email.lastCode(address), { cookie }));
    expect(await isVerified(address)).toBe(false);
  });

  it('the cookie from one sign-up does not finish another', async () => {
    const [mine, theirs] = [newEmail(), newEmail()];
    await customer.signup(theirs);
    await attacker.signup(mine);

    await expectRefused(await attacker.verifyEmail(theirs, email.lastCode(theirs)));
  });

  it("another browser's guesses do not use up the customer's three tries", async () => {
    const address = newEmail();
    await customer.signup(address);
    const code = email.lastCode(address);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await expectRefused(await attacker.verifyEmail(address, wrong));

    expect((await customer.verifyEmail(address, code)).status).toBe(200);
  });

  it('gives the same answer for an email with no pending sign-up', async () => {
    const pending = newEmail();
    await customer.signup(pending);

    const a = await attacker.verifyEmail(pending, '123456');
    const b = await attacker.verifyEmail(newEmail(), '123456');

    expect(a.status).toBe(400);
    expect(b.status).toBe(a.status);
    const [errorA, errorB] = [await errorOf(a), await errorOf(b)];
    expect(errorA.code).toBe('SIGN_UP_AGAIN');
    // Everything but the request id, which is unique to each request.
    expect({ ...errorB, requestId: null }).toEqual({ ...errorA, requestId: null });
  });
});

describe('a sign-up at the same moment as the code', () => {
  it('waits for the verification and then finds the email taken', async () => {
    const address = newEmail();
    await customer.signup(address);
    const code = email.lastCode(address);
    await passResendWait();

    // Hold the account row so both requests queue on it, the customer's first.
    const holder = await connect();
    try {
      await holder.client.query('begin');
      await holder.client.query('select 1 from users where email = $1 for update', [address]);
      const waiting = async (n: number) =>
        vi.waitFor(
          async () => {
            const { rows } = await conn.client.query<{ n: number }>(
              `select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`,
            );
            expect(rows[0]!.n).toBe(n);
          },
          { timeout: 20_000, interval: 50 },
        );
      const verifying = customer.verifyEmail(address, code);
      await waiting(1);
      const replacing = attacker.signup(address, ATTACKER_PASSWORD);
      await waiting(2);
      await holder.client.query('commit');

      expect((await verifying).status).toBe(200);
      const refused = await replacing;
      expect(refused.status).toBe(409);
      expect((await errorOf(refused)).code).toBe('EMAIL_TAKEN');
    } finally {
      await holder.end();
    }
    expect((await customer.login(address, PASSWORD)).status).toBe(200);
    expect((await attacker.login(address, ATTACKER_PASSWORD)).status).toBe(401);
  });
});

describe('the sign-up cookie', () => {
  it('is a short-lived httpOnly __Host- cookie and never in the body', async () => {
    const res = await customer.signup(newEmail());

    const line = cookieNamed(res, SIGNUP_COOKIE);
    expect(line).toBeDefined();
    const attributes = line!.split(';').map((part) => part.trim().toLowerCase());
    expect(attributes).toEqual(
      expect.arrayContaining(['httponly', 'secure', 'samesite=strict', 'path=/', 'max-age=86400']),
    );
    expect(attributes.some((part) => part.startsWith('domain='))).toBe(false);
    expect(await res.text()).not.toContain(line!.split(';')[0]!.split('=')[1]!);
  });

  it('still works after the code is resent', async () => {
    const address = newEmail();
    await customer.signup(address);
    await passResendWait();
    await customer.resendCode(address);

    const res = await customer.verifyEmail(address, email.lastCode(address));
    expect(res.status).toBe(200);
    expect(cookieNamed(res, CUSTOMER_COOKIE)).toBeDefined();
  });

  it('is given to another device that signs in with the right password, so it can finish', async () => {
    const address = newEmail();
    await customer.signup(address);
    const phone = customerClient({ email, google: new FakeGoogle() });

    const login = await phone.login(address, PASSWORD);

    expect(login.status).toBe(403);
    expect((await errorOf(login)).code).toBe('EMAIL_NOT_VERIFIED');
    expect(cookieNamed(login, SIGNUP_COOKIE)).toBeDefined();
    expect((await phone.verifyEmail(address, email.lastCode(address))).status).toBe(200);
  });

  it('is also set when the email could not be sent, so a resent code works', async () => {
    const address = newEmail();
    email.failNext = true;
    const res = await customer.signup(address);
    expect(res.status).toBe(503);
    expect(cookieNamed(res, SIGNUP_COOKIE)).toBeDefined();

    await passResendWait();
    await customer.resendCode(address);
    expect((await customer.verifyEmail(address, email.lastCode(address))).status).toBe(200);
  });

  it('is not given for a wrong password', async () => {
    const address = newEmail();
    await customer.signup(address);

    const login = await attacker.login(address, ATTACKER_PASSWORD);

    expect(login.status).toBe(401);
    expect(cookieNamed(login, SIGNUP_COOKIE)).toBeUndefined();
  });
});
