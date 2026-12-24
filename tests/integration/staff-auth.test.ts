import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src';
import { DAILY_CRON, runScheduled } from '../../src/jobs/scheduled';
import { cleanUpSignInCounters } from '../../src/modules/identity';
import { testDatabaseUrl } from './database-url';
import { connect, type Connection } from './harness';
import {
  ORIGIN,
  PASSWORD,
  SESSION_COOKIE,
  makeAdmin,
  resetStaffTables,
  sessionCookie,
  signedIn,
  staffClient,
} from './staff-app';

// Commits for real through the app; every test starts from empty staff tables.
let conn: Connection;
const client = staffClient();

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetStaffTables(conn.client);
});
afterAll(async () => {
  if (conn) await resetStaffTables(conn.client);
  await conn?.end();
});

const sessionCount = async (userId: string) =>
  (
    await conn.client.query<{ n: number }>(
      'select count(*)::int as n from staff_sessions where user_id = $1',
      [userId],
    )
  ).rows[0]!.n;

const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error;

describe('staff sign-in', () => {
  it('signs in: 12 h __Host- cookie (httpOnly, Secure, SameSite=Strict, Path=/), no token in the body', async () => {
    const admin = await makeAdmin(conn.db);

    const res = await client.signIn(admin.email, PASSWORD);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      staff: { id: admin.id, name: 'Test Admin', email: admin.email, role: 'admin' },
    });

    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const attributes = cookies[0]!.split(';').map((part) => part.trim().toLowerCase());
    expect(cookies[0]!.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(attributes).toEqual(
      expect.arrayContaining(['httponly', 'secure', 'samesite=strict', 'path=/', 'max-age=43200']),
    );
    expect(attributes.some((part) => part.startsWith('domain='))).toBe(false);
    // The session token travels only in the httpOnly cookie, never where script can read it.
    const token = decodeURIComponent(sessionCookie(res).split('=')[1]!).split('.')[0]!;
    expect(JSON.stringify(body)).not.toContain(token);

    const { rows } = await conn.client.query<{ hours: number; ip_address: string | null }>(
      `select (extract(epoch from (expires_at - now())) / 3600)::float8 as hours, ip_address
         from staff_sessions where user_id = $1`,
      [admin.id],
    );
    expect(rows).toHaveLength(1);
    // Not stored: the session doesn't need it (data minimisation).
    expect(rows[0]!.ip_address ?? '').toBe('');
    expect(rows[0]!.hours).toBeGreaterThan(11.9);
    expect(rows[0]!.hours).toBeLessThanOrEqual(12);
  });

  it('the cookie then identifies the staff member on GET /staff/me', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);

    const res = await client.call('GET', '/staff/me', { cookie });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      staff: { id: admin.id, name: 'Test Admin', email: admin.email, role: 'admin' },
    });
  });

  it('matches the email case-insensitively and ignores surrounding spaces', async () => {
    const admin = await makeAdmin(conn.db);

    const res = await client.signIn(`  ${admin.email.toUpperCase()} `, PASSWORD);

    expect(res.status).toBe(200);
  });

  it('wrong password: 401 INVALID_CREDENTIALS, no cookie, no session', async () => {
    const admin = await makeAdmin(conn.db);

    const res = await client.signIn(admin.email, 'Kitchen#2025');

    expect(res.status).toBe(401);
    expect(await errorOf(res)).toMatchObject({ code: 'INVALID_CREDENTIALS', field: null });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionCount(admin.id)).toBe(0);
  });

  it('an unknown email gets exactly the same answer as a wrong password', async () => {
    const admin = await makeAdmin(conn.db);

    const wrong = await client.signIn(admin.email, 'Kitchen#2025');
    const unknown = await client.signIn('nobody@esweet.test', 'Kitchen#2025');

    expect(unknown.status).toBe(wrong.status);
    const [a, b] = [await errorOf(wrong), await errorOf(unknown)];
    expect({ ...b, requestId: '' }).toEqual({ ...a, requestId: '' });
  });

  it('a malformed body is a VALIDATION_ERROR, not a sign-in failure', async () => {
    const res = await client.call('POST', '/staff/auth/sign-in', { body: { email: 'x' } });

    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('a session past its 12 hours is refused', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    await conn.client.query(
      `update staff_sessions set expires_at = now() - interval '1 second' where user_id = $1`,
      [admin.id],
    );

    const res = await client.call('GET', '/staff/me', { cookie });

    expect(res.status).toBe(401);
    expect(await errorOf(res)).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('using the session does not extend it past 12 hours', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    await conn.client.query(
      `update staff_sessions set expires_at = now() + interval '10 minutes' where user_id = $1`,
      [admin.id],
    );

    expect((await client.call('GET', '/staff/me', { cookie })).status).toBe(200);

    const { rows } = await conn.client.query<{ minutes: number }>(
      `select (extract(epoch from (expires_at - now())) / 60)::float8 as minutes
         from staff_sessions where user_id = $1`,
      [admin.id],
    );
    expect(rows[0]!.minutes).toBeLessThanOrEqual(10);
  });

  it('ends after an hour without activity, and deletes the session', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    await conn.client.query(
      `update staff_sessions set last_seen_at = now() - interval '61 minutes' where user_id = $1`,
      [admin.id],
    );

    const res = await client.call('GET', '/staff/me', { cookie });

    expect(res.status).toBe(401);
    expect(await sessionCount(admin.id)).toBe(0);
  });

  it('activity within the hour keeps it going and records the activity', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    await conn.client.query(
      `update staff_sessions set last_seen_at = now() - interval '50 minutes' where user_id = $1`,
      [admin.id],
    );

    expect((await client.call('GET', '/staff/me', { cookie })).status).toBe(200);

    const { rows } = await conn.client.query<{ seconds: number }>(
      `select extract(epoch from (now() - last_seen_at))::float8 as seconds from staff_sessions where user_id = $1`,
      [admin.id],
    );
    expect(rows[0]!.seconds).toBeLessThan(60);
  });

  it('records activity at most every 5 minutes (no write on every request)', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    await conn.client.query(
      `update staff_sessions set last_seen_at = now() - interval '2 minutes' where user_id = $1`,
      [admin.id],
    );

    expect((await client.call('GET', '/staff/me', { cookie })).status).toBe(200);

    const { rows } = await conn.client.query<{ seconds: number }>(
      `select extract(epoch from (now() - last_seen_at))::float8 as seconds from staff_sessions where user_id = $1`,
      [admin.id],
    );
    expect(rows[0]!.seconds).toBeGreaterThan(110);
  });

  it("serves none of Better Auth's own endpoints, so there is no way to sign up", async () => {
    for (const path of [
      '/staff/auth/sign-up/email',
      '/auth/sign-up/email',
      '/staff/auth/get-session',
    ]) {
      const res = await client.call('POST', path, {
        body: { email: 'new@esweet.test', password: PASSWORD, name: 'New' },
      });
      expect(res.status).toBe(404);
    }
    const { rows } = await conn.client.query('select 1 from staff_users');
    expect(rows).toHaveLength(0);
  });

  it('responses are never cached', async () => {
    const admin = await makeAdmin(conn.db);
    const res = await client.signIn(admin.email, PASSWORD);

    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('a missing, forged or tampered cookie is UNAUTHENTICATED', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);
    const [name, value] = cookie.split('=') as [string, string];
    const tampered = `${name}=${value.slice(0, -3)}${value.endsWith('abc') ? 'xyz' : 'abc'}`;

    for (const attempt of [
      undefined,
      tampered,
      `${name}=forged.value`,
      `better-auth.session_token=${value}`,
    ]) {
      const res = await client.call('GET', '/staff/me', attempt ? { cookie: attempt } : {});
      expect(res.status).toBe(401);
    }
  });

  it('sign-out deletes the session and clears the cookie; the old cookie stops working', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);

    const res = await client.call('POST', '/staff/auth/sign-out', { cookie });

    expect(res.status).toBe(204);
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(cleared?.toLowerCase()).toContain('max-age=0');
    expect(await sessionCount(admin.id)).toBe(0);
    expect((await client.call('GET', '/staff/me', { cookie })).status).toBe(401);
  });
});

// In any 15-minute window: 10 failures per email from one network (IPv6 per /64), so a stranger's
// wrong passwords block only the stranger; 20 per network across emails; and 100 per email across
// all networks, which slows guessing spread over many of them.
describe('sign-in rate limit (counted in Postgres)', () => {
  const wrongTimes = async (email: string, times: number, ip?: string) => {
    for (let i = 0; i < times; i++) {
      const res = await client.signIn(email, 'Wrong#Password1', { ip });
      expect(res.status).toBe(401);
    }
  };

  it('after 10 wrong passwords for one email from one network, even the right one is refused there', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10);

    const res = await client.signIn(admin.email, PASSWORD);

    expect(res.status).toBe(429);
    expect(await errorOf(res)).toMatchObject({ code: 'RATE_LIMITED', field: null });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionCount(admin.id)).toBe(0);
  });

  it('counts per email whatever the case or spacing', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email.toUpperCase(), 4, '198.51.100.1');
    await wrongTimes(` ${admin.email} `, 6, '198.51.100.1');

    expect((await client.signIn(admin.email, PASSWORD, { ip: '198.51.100.1' })).status).toBe(429);
  });

  it('wrong passwords from another network do not lock the staff member out', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10, '198.51.100.66');

    expect((await client.signIn(admin.email, PASSWORD, { ip: '198.51.100.66' })).status).toBe(429);
    expect((await client.signIn(admin.email, PASSWORD, { ip: '203.0.113.7' })).status).toBe(200);
  });

  it('refused tries do not count towards the limit across networks, so one network cannot trip it', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10, '198.51.100.66');
    for (let i = 0; i < 100; i++) {
      const res = await client.signIn(admin.email, 'Wrong#Password1', { ip: '198.51.100.66' });
      expect(res.status).toBe(429);
    }

    expect((await client.signIn(admin.email, PASSWORD, { ip: '203.0.113.7' })).status).toBe(200);
  });

  it('the staff member signing in does not give another network more guesses', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10, '198.51.100.66');

    expect((await client.signIn(admin.email, PASSWORD, { ip: '203.0.113.7' })).status).toBe(200);

    expect(
      (await client.signIn(admin.email, 'Wrong#Password1', { ip: '198.51.100.66' })).status,
    ).toBe(429);
  });

  it('per email, a whole IPv6 /64 is one network; the next /64 is another', async () => {
    const admin = await makeAdmin(conn.db);
    for (let i = 1; i <= 10; i++) await wrongTimes(admin.email, 1, `2001:db8:5:6::${i}`);

    expect(
      (await client.signIn(admin.email, PASSWORD, { ip: '2001:db8:5:6:ffff::1' })).status,
    ).toBe(429);
    expect((await client.signIn(admin.email, PASSWORD, { ip: '2001:db8:5:7::1' })).status).toBe(
      200,
    );
  });

  // 100 real password hashes: longer than the default timeout on a slow machine.
  it(
    'guessing one email from many networks at once gets no more than 100 password checks',
    { timeout: 240_000 },
    async () => {
      const admin = await makeAdmin(conn.db);
      const networks = Array.from({ length: 11 }, (_, i) => `198.51.100.${100 + i}`);

      const statuses: number[] = [];
      for (let round = 0; round < 10; round++) {
        const answers = await Promise.all(
          networks.map((ip) => client.signIn(admin.email, 'Wrong#Password1', { ip })),
        );
        statuses.push(...answers.map((res) => res.status));
      }

      expect(statuses.filter((status) => status === 401)).toHaveLength(100);
      expect(statuses.filter((status) => status === 429)).toHaveLength(10);
      expect((await client.signIn(admin.email, PASSWORD, { ip: '203.0.113.7' })).status).toBe(429);
    },
  );

  it('the email limit does not lock out another account on the same IP', async () => {
    const [locked, other] = [await makeAdmin(conn.db), await makeAdmin(conn.db)];
    await wrongTimes(locked.email, 10);

    expect((await client.signIn(other.email, PASSWORD)).status).toBe(200);
  });

  it('after 20 failures from one IP across many emails, that IP is refused; another IP is not', async () => {
    const admin = await makeAdmin(conn.db);
    for (let i = 0; i < 20; i++) {
      const res = await client.signIn(`guess-${i}@esweet.test`, 'Wrong#Password1', {
        ip: '198.51.100.20',
      });
      expect(res.status).toBe(401);
    }

    expect((await client.signIn(admin.email, PASSWORD, { ip: '198.51.100.20' })).status).toBe(429);
    expect((await client.signIn(admin.email, PASSWORD, { ip: '198.51.100.21' })).status).toBe(200);
  });

  it('counts IPv6 per /64: addresses in one /64 share a counter, the next /64 does not', async () => {
    const admin = await makeAdmin(conn.db);
    for (let i = 1; i <= 20; i++) {
      const res = await client.signIn(`guess-${i}@esweet.test`, 'Wrong#Password1', {
        ip: `2001:db8:5:6::${i.toString(16)}`,
      });
      expect(res.status).toBe(401);
    }

    expect(
      (await client.signIn(admin.email, PASSWORD, { ip: '2001:db8:5:6:ffff::1' })).status,
    ).toBe(429);
    expect((await client.signIn(admin.email, PASSWORD, { ip: '2001:db8:5:7::1' })).status).toBe(
      200,
    );
  });

  it('logs failed and rate-limited sign-ins without the email or IP', async () => {
    const admin = await makeAdmin(conn.db);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await wrongTimes(admin.email, 10, '198.51.100.40');
      expect((await client.signIn(admin.email, PASSWORD, { ip: '198.51.100.40' })).status).toBe(
        429,
      );

      const lines = warn.mock.calls.map((call) => String(call[0]));
      const events = lines.map((line) => (JSON.parse(line) as { event: string }).event);
      expect(events.filter((e) => e === 'staff_sign_in_failed')).toHaveLength(10);
      expect(events.filter((e) => e === 'staff_sign_in_rate_limited')).toHaveLength(1);
      expect(lines.join(' ')).not.toContain(admin.email);
      expect(lines.join(' ')).not.toContain('198.51.100');
    } finally {
      warn.mockRestore();
    }
  });

  it('the window ends: 15 minutes later that network can sign in again', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10);
    expect((await client.signIn(admin.email, PASSWORD)).status).toBe(429);

    await conn.client.query(
      `update auth_rate_limits set window_started_at = window_started_at - interval '15 minutes 1 second'`,
    );

    expect((await client.signIn(admin.email, PASSWORD)).status).toBe(200);
  });

  it('a successful sign-in clears the failures for that email and network', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 9);
    expect((await client.signIn(admin.email, PASSWORD)).status).toBe(200);
    await wrongTimes(admin.email, 9);

    expect((await client.signIn(admin.email, PASSWORD)).status).toBe(200);
  });

  it('requests sent all at once get no more than 10 password checks between them', async () => {
    const admin = await makeAdmin(conn.db);

    const results = await Promise.all(
      Array.from({ length: 25 }, () => client.signIn(admin.email, 'Wrong#Password1')),
    );
    const statuses = results.map((res) => res.status);

    // A 401 means the password was checked; a 429 means it was refused before hashing.
    expect(statuses.filter((status) => status === 401)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(15);
    expect((await client.signIn(admin.email, PASSWORD)).status).toBe(429);
  });

  it('lives in Postgres, not Worker memory: a fresh app is limited too, and no raw email or IP is stored', async () => {
    const admin = await makeAdmin(conn.db);
    await wrongTimes(admin.email, 10, '198.51.100.30');

    const freshIsolate = staffClient(buildApp());
    expect((await freshIsolate.signIn(admin.email, PASSWORD, { ip: '198.51.100.30' })).status).toBe(
      429,
    );

    const { rows } = await conn.client.query<{ bucket: string; key: string }>(
      'select bucket, key from auth_rate_limits',
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.key).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(admin.email);
      expect(JSON.stringify(row)).not.toContain('198.51.100');
    }
  });
});

describe('cleaning up sign-in counters', () => {
  it('deletes windows that ended and keeps the live ones', async () => {
    await conn.client.query(`
      insert into auth_rate_limits (bucket, key, window_started_at, count) values
        ('staff_sign_in_email', 'old', now() - interval '15 minutes 1 second', 3),
        ('staff_sign_in_ip', 'older', now() - interval '2 days', 9),
        ('staff_sign_in_email', 'live', now() - interval '14 minutes', 4)`);

    expect(await cleanUpSignInCounters(conn.db)).toBe(2);
    const { rows } = await conn.client.query('select key from auth_rate_limits');
    expect(rows).toEqual([{ key: 'live' }]);
    expect(await cleanUpSignInCounters(conn.db)).toBe(0);
  });

  it('deletes every counter a failed sign-in leaves, once its window has ended', async () => {
    const admin = await makeAdmin(conn.db);
    expect((await client.signIn(admin.email, 'Wrong#Password1')).status).toBe(401);
    await conn.client.query(
      `update auth_rate_limits set window_started_at = window_started_at - interval '15 minutes 1 second'`,
    );

    await cleanUpSignInCounters(conn.db);

    expect((await conn.client.query('select 1 from auth_rate_limits')).rows).toHaveLength(0);
  });

  it('runs from the daily cron schedule', async () => {
    await conn.client.query(`
      insert into auth_rate_limits (bucket, key, window_started_at, count)
      values ('staff_sign_in_ip', 'old', now() - interval '1 day', 2)`);

    await runScheduled(DAILY_CRON, {
      APP_ENV: 'local',
      HYPERDRIVE: { connectionString: testDatabaseUrl() },
    });

    expect((await conn.client.query('select 1 from auth_rate_limits')).rows).toHaveLength(0);
  });
});

describe('CSRF on staff routes', () => {
  it('refuses a sign-in from another origin before any password check or counter', async () => {
    const admin = await makeAdmin(conn.db);

    const res = await client.signIn(admin.email, PASSWORD, { origin: 'https://evil.example' });

    expect(res.status).toBe(403);
    expect(await errorOf(res)).toMatchObject({ code: 'FORBIDDEN' });
    expect(res.headers.getSetCookie()).toEqual([]);
    const { rows } = await conn.client.query('select 1 from auth_rate_limits');
    expect(rows).toHaveLength(0);
  });

  it('refuses a sign-in with neither Origin nor Sec-Fetch-Site (fail closed)', async () => {
    const admin = await makeAdmin(conn.db);

    expect((await client.signIn(admin.email, PASSWORD, { origin: null })).status).toBe(403);
  });

  it('refuses a cross-site sign-out, and the session survives it', async () => {
    const admin = await makeAdmin(conn.db);
    const cookie = await signedIn(client, admin);

    const res = await client.call('POST', '/staff/auth/sign-out', {
      cookie,
      origin: 'https://evil.example',
    });

    expect(res.status).toBe(403);
    expect((await client.call('GET', '/staff/me', { cookie })).status).toBe(200);
  });

  it('accepts our own origin', async () => {
    const admin = await makeAdmin(conn.db);

    expect((await client.signIn(admin.email, PASSWORD, { origin: ORIGIN })).status).toBe(200);
  });
});
