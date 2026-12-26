import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, type Connection } from './harness';
import {
  PASSWORD,
  SESSION_COOKIE,
  makeAdmin,
  makeStaff,
  resetStaffTables,
  signedIn,
  staffClient,
  type TestStaff,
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

type Member = { id: string; name: string; email: string; role: string; active: boolean };
type ErrorBody = { code: string; message: string; field: string | null; requestId: string };

const errorOf = async (res: Response) => ((await res.json()) as { error: ErrorBody }).error;
const memberOf = async (res: Response) => ((await res.json()) as { member: Member }).member;

const deactivate = (cookie: string | undefined, id: string, options = {}) =>
  client.call('POST', `/staff/members/${id}/deactivate`, { cookie, ...options });
const reactivate = (cookie: string | undefined, id: string, options = {}) =>
  client.call('POST', `/staff/members/${id}/reactivate`, { cookie, ...options });
const me = (cookie: string) => client.call('GET', '/staff/me', { cookie });
const invite = (cookie: string, email: string) =>
  client.call('POST', '/staff/invites', { cookie, body: { email, role: 'chef' } });

const count = async (sql: string, params: unknown[] = []) =>
  (await conn.client.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`, params))
    .rows[0]!.n;
const isActive = async (id: string) =>
  (await count('select 1 from staff_users where id = $1 and deactivated_at is null', [id])) === 1;
const auditOf = async (id: string) =>
  (
    await conn.client.query(
      `select actor_id, actor_role, action, before, after from audit_log
        where entity_id = $1 and action in
          ('staff_user.deactivated', 'staff_user.reactivated', 'staff_invite.revoked')
        order by id`,
      [id],
    )
  ).rows;

const asAdmin = async () => {
  const admin = await makeAdmin(conn.db);
  return { admin, cookie: await signedIn(client, admin) };
};

/**
 * Sends the requests one after another while every staff row is locked, so each is past its
 * session check and queued before any can write; then lets them go, in that order.
 */
const whileStaffRowsAreHeld = async (sends: (() => Promise<Response>)[]): Promise<Response[]> => {
  const holder = await connect();
  const pending: Promise<Response>[] = [];
  try {
    await holder.client.query('begin');
    await holder.client.query('select 1 from staff_users order by id for update');
    try {
      for (const send of sends) {
        pending.push(send());
        await vi.waitFor(
          async () => {
            const waiting = await count(
              `select 1 from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`,
            );
            expect(waiting).toBe(pending.length);
          },
          { timeout: 15_000, interval: 50 },
        );
      }
    } finally {
      await holder.client.query('commit');
    }
    return await Promise.all(pending);
  } finally {
    await holder.end();
  }
};

describe('deactivating a staff member', () => {
  it('signs them out everywhere at once, keeps their record and is audited', async () => {
    const { admin, cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'attendant');
    const till = await signedIn(client, staff);
    const phone = await signedIn(client, staff);

    const res = await deactivate(cookie, staff.id);

    expect(res.status).toBe(200);
    expect(await memberOf(res)).toEqual({
      id: staff.id,
      name: 'Test attendant',
      email: staff.email,
      role: 'attendant',
      active: false,
    });
    for (const session of [till, phone]) expect((await me(session)).status).toBe(401);
    expect(await count('select 1 from staff_sessions where user_id = $1', [staff.id])).toBe(0);
    // The row stays, so orders and reports can still say who did what.
    expect(await count('select 1 from staff_users where id = $1', [staff.id])).toBe(1);
    expect(await auditOf(staff.id)).toEqual([
      {
        actor_id: admin.id,
        actor_role: 'admin',
        action: 'staff_user.deactivated',
        before: { active: true },
        after: { active: false },
      },
    ]);
    // Nobody else is signed out.
    expect((await me(cookie)).status).toBe(200);
  });

  it('the right password then gets the same answer as a wrong one, and no session', async () => {
    const { cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'chef');
    expect((await deactivate(cookie, staff.id)).status).toBe(200);

    const right = await client.signIn(staff.email, PASSWORD);
    const wrong = await client.signIn(staff.email, 'Wrong#Password1');

    expect(right.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(right.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(
      false,
    );
    const [rightError, wrongError] = [await errorOf(right), await errorOf(wrong)];
    expect(rightError.code).toBe('INVALID_CREDENTIALS');
    // Everything but the request id, which is unique to each request.
    expect({ ...rightError, requestId: null }).toEqual({ ...wrongError, requestId: null });
    expect(await count('select 1 from staff_sessions where user_id = $1', [staff.id])).toBe(0);
  });

  it('a session that slipped in during the deactivation is refused, and stays dead afterwards', async () => {
    const { cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'chef');
    const session = await signedIn(client, staff);
    // As if a sign-in finished just after the sessions were deleted.
    await conn.client.query('update staff_users set deactivated_at = now() where id = $1', [
      staff.id,
    ]);

    // Reactivated before that session is ever used: it must not come back to life.
    expect((await reactivate(cookie, staff.id)).status).toBe(200);
    expect((await me(session)).status).toBe(401);

    const second = await signedIn(client, staff);
    await conn.client.query('update staff_users set deactivated_at = now() where id = $1', [
      staff.id,
    ]);
    expect((await me(second)).status).toBe(401);
  });

  it('cancels the open invites they sent, so they cannot come back under another email', async () => {
    const { admin, cookie } = await asAdmin();
    const leaving = await makeAdmin(conn.db);
    const leavingCookie = await signedIn(client, leaving);
    const sent = (await (await invite(leavingCookie, 'backdoor@esweet.test')).json()) as {
      token: string;
      invite: { id: string };
    };
    const kept = (await (await invite(cookie, 'cook@esweet.test')).json()) as { token: string };

    expect((await deactivate(cookie, leaving.id)).status).toBe(200);

    const accept = (token: string) =>
      client.call('POST', '/staff/invites/accept', {
        body: { token, name: 'New Person', password: PASSWORD },
      });
    const refused = await accept(sent.token);
    expect(refused.status).toBe(400);
    expect((await errorOf(refused)).code).toBe('INVITE_INVALID');
    expect(await auditOf(sent.invite.id)).toEqual([
      expect.objectContaining({ actor_id: admin.id, action: 'staff_invite.revoked' }),
    ]);
    expect((await accept(kept.token)).status).toBe(201);
  });

  // Rows are locked in id order, so who has the lower id decides which request can go first.
  it.each([
    ['lower', 0],
    ['higher', 1],
  ])(
    'an invite they send at that same moment does not survive (their id is the %s one)',
    async (_label, position) => {
      const admins = [await makeAdmin(conn.db), await makeAdmin(conn.db)].sort((a, b) =>
        a.id < b.id ? -1 : 1,
      );
      const leaving = admins[position]!;
      const cookie = await signedIn(client, admins[1 - position]!);
      const leavingCookie = await signedIn(client, leaving);

      const [removed, invited] = await whileStaffRowsAreHeld([
        () => deactivate(cookie, leaving.id),
        () => invite(leavingCookie, 'backdoor@esweet.test'),
      ]);

      expect(removed!.status).toBe(200);
      // Refused if the deactivation went first; if the invite did, it was made and then revoked.
      expect([201, 401]).toContain(invited!.status);
      expect(await count('select 1 from staff_invites where revoked_at is null')).toBe(0);
      if (invited!.status === 201) {
        const { token } = (await invited!.json()) as { token: string };
        const res = await client.call('POST', '/staff/invites/accept', {
          body: { token, name: 'New Person', password: PASSWORD },
        });
        expect((await errorOf(res)).code).toBe('INVITE_INVALID');
      }
    },
  );

  it('twice is fine: the same answer and only one audit row', async () => {
    const { cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'driver');

    const first = await deactivate(cookie, staff.id);
    const second = await deactivate(cookie, staff.id);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await memberOf(second)).toEqual(await memberOf(first));
    expect(await auditOf(staff.id)).toHaveLength(1);
  });

  it('their email cannot be invited again: they are reactivated instead', async () => {
    const { cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'chef');
    expect((await deactivate(cookie, staff.id)).status).toBe(200);

    const res = await invite(cookie, staff.email);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('EMAIL_TAKEN');
  });
});

describe('there is always an active admin', () => {
  it('an admin cannot deactivate themselves, even with other admins around', async () => {
    const { admin, cookie } = await asAdmin();
    await makeAdmin(conn.db);

    const res = await deactivate(cookie, admin.id);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('CONFLICT');
    expect(await isActive(admin.id)).toBe(true);
    expect((await me(cookie)).status).toBe(200);
    expect(await auditOf(admin.id)).toEqual([]);
  });

  it('two admins deactivating each other at the same moment: exactly one succeeds', async () => {
    const [a, b] = [await makeAdmin(conn.db), await makeAdmin(conn.db)];
    const [cookieA, cookieB] = [await signedIn(client, a), await signedIn(client, b)];

    const results = await whileStaffRowsAreHeld([
      () => deactivate(cookieA, b.id),
      () => deactivate(cookieB, a.id),
    ]);

    expect(results.filter((res) => res.status === 200)).toHaveLength(1);
    // The loser was deactivated while waiting, so they are no longer signed in.
    expect(results.filter((res) => res.status === 401)).toHaveLength(1);
    expect([await isActive(a.id), await isActive(b.id)].filter(Boolean)).toHaveLength(1);
  });
});

describe('reactivating a staff member', () => {
  it('lets them sign in again with the same password and role, and is audited once', async () => {
    const { admin, cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'chef');
    const old = await signedIn(client, staff);
    await deactivate(cookie, staff.id);

    const res = await reactivate(cookie, staff.id);

    expect(res.status).toBe(200);
    expect(await memberOf(res)).toMatchObject({ id: staff.id, role: 'chef', active: true });
    expect((await reactivate(cookie, staff.id)).status).toBe(200);
    expect((await me(old)).status).toBe(401);
    expect((await me(await signedIn(client, staff))).status).toBe(200);
    expect((await auditOf(staff.id)).slice(1)).toEqual([
      {
        actor_id: admin.id,
        actor_role: 'admin',
        action: 'staff_user.reactivated',
        before: { active: false },
        after: { active: true },
      },
    ]);
  });
});

describe('listing staff', () => {
  it('shows everyone with whether they are active, and nothing secret', async () => {
    const { admin, cookie } = await asAdmin();
    const staff = await makeStaff(conn.db, client, 'driver');
    await deactivate(cookie, staff.id);

    const res = await client.call('GET', '/staff/members', { cookie });

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const { members } = (await res.json()) as { members: Member[] };
    for (const member of members) {
      expect(Object.keys(member).sort()).toEqual(['active', 'email', 'id', 'name', 'role']);
    }
    expect(members).toContainEqual(expect.objectContaining({ id: admin.id, active: true }));
    expect(members).toContainEqual(
      expect.objectContaining({ id: staff.id, email: staff.email, active: false }),
    );
  });
});

describe('who may do it', () => {
  const everyRoute = (cookie: string | undefined, target: TestStaff, options = {}) => [
    () => deactivate(cookie, target.id, options),
    () => reactivate(cookie, target.id, options),
  ];
  const list = (cookie: string | undefined) => () =>
    client.call('GET', '/staff/members', { cookie });

  it.each(['chef', 'attendant', 'driver'] as const)('a %s is FORBIDDEN', async (role) => {
    const target = await makeAdmin(conn.db);
    const cookie = await signedIn(client, await makeStaff(conn.db, client, role));

    for (const send of [...everyRoute(cookie, target), list(cookie)]) {
      const res = await send();
      expect(res.status).toBe(403);
      expect((await errorOf(res)).code).toBe('FORBIDDEN');
    }
    expect(await isActive(target.id)).toBe(true);
  });

  it('without a session it is UNAUTHENTICATED', async () => {
    const target = await makeAdmin(conn.db);

    for (const send of [...everyRoute(undefined, target), list(undefined)]) {
      expect((await send()).status).toBe(401);
    }
    expect(await isActive(target.id)).toBe(true);
  });

  it('an admin is refused from another origin (CSRF)', async () => {
    const { cookie } = await asAdmin();
    const target = await makeAdmin(conn.db);

    for (const send of everyRoute(cookie, target, { origin: 'https://evil.example' })) {
      expect((await send()).status).toBe(403);
    }
    expect(await isActive(target.id)).toBe(true);
  });

  it('an unknown id is NOT_FOUND', async () => {
    const { cookie } = await asAdmin();
    const unknown = { id: '00000000-0000-4000-8000-000000000000' } as TestStaff;

    for (const send of everyRoute(cookie, unknown)) {
      const res = await send();
      expect(res.status).toBe(404);
      expect((await errorOf(res)).code).toBe('NOT_FOUND');
    }
  });
});
