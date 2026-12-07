import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { expect } from 'vitest';
import { buildApp } from '../../src';
import { createAdmin, type StaffRole } from '../../src/modules/identity';
import type { Db } from '../../src/shared/db';
import { testDatabaseUrl } from './database-url';

/**
 * Drives the real app (routes, middleware, Better Auth) against the test database. Every request
 * opens and closes its own database client, as on Workers, so these tests commit for real: call
 * resetStaffTables between tests. audit_log can't be truncated (it is append-only), so tests find
 * their audit rows by entity id.
 */

export const ORIGIN = 'https://esweet.test';
export const SESSION_COOKIE = '__Host-esweet_staff_session';
export const PASSWORD = 'Kitchen#2026';

const env = {
  APP_ENV: 'local',
  HYPERDRIVE: { connectionString: testDatabaseUrl() },
  // A throwaway signing key for this test run, made fresh each time. Not a real secret.
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ALLOWED_ORIGINS: 'https://esweet.test',
};

type CallOptions = {
  body?: unknown;
  cookie?: string;
  /** CF-Connecting-IP; Cloudflare always sets it in front of the Worker. */
  ip?: string;
  /** The Origin header; null sends none. */
  origin?: string | null;
  headers?: Record<string, string>;
};

export const staffClient = (app = buildApp()) => {
  const call = async (method: string, path: string, options: CallOptions = {}) => {
    const { body, cookie, ip = '203.0.113.10', origin = ORIGIN, headers = {} } = options;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;

    const res = await app.request(
      `${ORIGIN}/api${path}`,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': ip,
          ...(origin === null ? {} : { Origin: origin }),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
      ctx,
    );
    // Closes the request's database client (the app does it through waitUntil).
    await Promise.all(pending);
    return res;
  };

  return {
    call,
    signIn: (email: string, password: string, options: Omit<CallOptions, 'body'> = {}) =>
      call('POST', '/staff/auth/sign-in', { ...options, body: { email, password } }),
  };
};

export type StaffClient = ReturnType<typeof staffClient>;

/** `name=value` of the session cookie a response sets, for the next request's Cookie header. */
export const sessionCookie = (res: Response): string => {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!line) throw new Error('no session cookie was set');
  return line.split(';')[0]!;
};

export type TestStaff = { id: string; email: string; password: string; role: StaffRole };

let counter = 0;
const nextEmail = (role: string) => `${role}-${++counter}-${Date.now()}@esweet.test`;

/** An admin made the way production makes one: through createAdmin (the script's service). */
export const makeAdmin = async (db: Db): Promise<TestStaff> => {
  const email = nextEmail('admin');
  const { id } = await createAdmin(db, { email, name: 'Test Admin', password: PASSWORD });
  return { id, email, password: PASSWORD, role: 'admin' };
};

/** A staff member with a non-admin role, made through the real invite and accept routes. */
export const makeStaff = async (
  db: Db,
  client: StaffClient,
  role: Exclude<StaffRole, 'admin'>,
): Promise<TestStaff> => {
  const admin = await makeAdmin(db);
  const cookie = sessionCookie(await client.signIn(admin.email, admin.password));
  const email = nextEmail(role);

  const invited = await client.call('POST', '/staff/invites', { cookie, body: { email, role } });
  expect(invited.status).toBe(201);
  const { token } = (await invited.json()) as { token: string };

  const accepted = await client.call('POST', '/staff/invites/accept', {
    body: { token, name: `Test ${role}`, password: PASSWORD },
  });
  expect(accepted.status).toBe(201);
  const { staff } = (await accepted.json()) as { staff: { id: string } };
  return { id: staff.id, email, password: PASSWORD, role };
};

export const signedIn = async (client: StaffClient, staff: TestStaff): Promise<string> => {
  const res = await client.signIn(staff.email, staff.password);
  expect(res.status).toBe(200);
  return sessionCookie(res);
};

/** Empties every staff table (sessions, accounts and invites go with staff_users) and the counters. */
export const resetStaffTables = async (client: Client): Promise<void> => {
  await client.query('truncate staff_users, staff_invites, auth_rate_limits cascade');
};
