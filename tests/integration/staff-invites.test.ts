import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdmin } from '../../src/modules/identity';
import { connect, type Connection } from './harness';
import {
  PASSWORD,
  makeAdmin,
  makeStaff,
  resetStaffTables,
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

type InviteResponse = {
  invite: { id: string; email: string; role: string; expiresAt: string };
  token: string;
};

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; field: string | null } }).error;

const count = async (sql: string, params: unknown[] = []) =>
  (await conn.client.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`, params))
    .rows[0]!.n;

const auditRows = async (entityType: string, entityId: string) =>
  (
    await conn.client.query(
      `select actor_id, actor_role, action, entity_type, entity_id, before, after
         from audit_log where entity_type = $1 and entity_id = $2 order by id`,
      [entityType, entityId],
    )
  ).rows;

const asAdmin = async () => {
  const admin = await makeAdmin(conn.db);
  return { admin, cookie: await signedIn(client, admin) };
};

const invite = (cookie: string, body: unknown) =>
  client.call('POST', '/staff/invites', { cookie, body });

const accept = (body: unknown, options: { origin?: string } = {}) =>
  client.call('POST', '/staff/invites/accept', { body, ...options });

describe('inviting staff', () => {
  it('an admin invites a kitchen user: 201, the token once, only its hash stored, audited in the same transaction', async () => {
    const { admin, cookie } = await asAdmin();

    const res = await invite(cookie, { email: '  New.Cook@Esweet.TEST ', role: 'kitchen' });

    expect(res.status).toBe(201);
    const body = (await res.json()) as InviteResponse;
    expect(body.invite).toMatchObject({ email: 'new.cook@esweet.test', role: 'kitchen' });
    expect(Object.keys(body.invite).sort()).toEqual(['email', 'expiresAt', 'id', 'role']);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const hours = (Date.parse(body.invite.expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47.9);
    expect(hours).toBeLessThanOrEqual(48);

    const { rows } = await conn.client.query('select * from staff_invites where id = $1', [
      body.invite.id,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(createHash('sha256').update(body.token).digest('hex'));
    expect(JSON.stringify(rows[0])).not.toContain(body.token);
    expect(rows[0].invited_by).toBe(admin.id);

    expect(await auditRows('staff_invite', body.invite.id)).toEqual([
      {
        actor_id: admin.id,
        actor_role: 'admin',
        action: 'staff_invite.created',
        entity_type: 'staff_invite',
        entity_id: body.invite.id,
        before: null,
        after: { email: '[changed]', role: 'kitchen', expiresAt: body.invite.expiresAt },
      },
    ]);
  });

  it.each(['counter', 'dispatcher'] as const)('an admin can invite a %s user', async (role) => {
    const { cookie } = await asAdmin();

    expect((await invite(cookie, { email: `${role}@esweet.test`, role })).status).toBe(201);
  });

  it('a role a user may not grant: an admin inviting an admin is FORBIDDEN, nothing written', async () => {
    const { cookie } = await asAdmin();

    const res = await invite(cookie, { email: 'boss@esweet.test', role: 'admin' });

    expect(res.status).toBe(403);
    expect(await errorOf(res)).toMatchObject({ code: 'FORBIDDEN', field: 'role' });
    expect(await count('select 1 from staff_invites')).toBe(0);
  });

  it.each(['rider', 'owner', 'customer', 'Admin', 'KITCHEN', ''])(
    'a role that does not exist ("%s") is a VALIDATION_ERROR on role',
    async (role) => {
      const { cookie } = await asAdmin();

      const res = await invite(cookie, { email: 'someone@esweet.test', role });

      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'role' });
      expect(await count('select 1 from staff_invites')).toBe(0);
    },
  );

  it.each(['kitchen', 'counter', 'dispatcher'] as const)(
    'a %s user calling the admin-only invite route is FORBIDDEN, nothing written',
    async (role) => {
      const staff = await makeStaff(conn.db, client, role);
      const cookie = await signedIn(client, staff);
      const before = await count('select 1 from staff_invites');

      for (const grant of ['kitchen', 'counter', 'dispatcher', 'admin']) {
        const res = await invite(cookie, { email: 'friend@esweet.test', role: grant });
        expect(res.status).toBe(403);
        expect(await errorOf(res)).toMatchObject({ code: 'FORBIDDEN' });
      }
      expect(await count('select 1 from staff_invites')).toBe(before);
    },
  );

  it('without a session it is UNAUTHENTICATED', async () => {
    const res = await client.call('POST', '/staff/invites', {
      body: { email: 'friend@esweet.test', role: 'kitchen' },
    });

    expect(res.status).toBe(401);
    expect(await errorOf(res)).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('even an admin is refused from another origin (CSRF)', async () => {
    const { cookie } = await asAdmin();

    const res = await client.call('POST', '/staff/invites', {
      cookie,
      origin: 'https://evil.example',
      body: { email: 'friend@esweet.test', role: 'kitchen' },
    });

    expect(res.status).toBe(403);
    expect(await count('select 1 from staff_invites')).toBe(0);
  });

  it('an email that is already staff is EMAIL_TAKEN', async () => {
    const { admin, cookie } = await asAdmin();

    const res = await invite(cookie, { email: admin.email.toUpperCase(), role: 'kitchen' });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'EMAIL_TAKEN', field: 'email' });
  });

  it('a new invite to the same email replaces the old one; the old token stops working', async () => {
    const { cookie } = await asAdmin();
    const first = (await (
      await invite(cookie, { email: 'cook@esweet.test', role: 'kitchen' })
    ).json()) as InviteResponse;
    const second = (await (
      await invite(cookie, { email: 'cook@esweet.test', role: 'counter' })
    ).json()) as InviteResponse;

    const old = await accept({ token: first.token, name: 'Cook', password: PASSWORD });
    expect(old.status).toBe(400);
    expect(await errorOf(old)).toMatchObject({ code: 'INVITE_INVALID' });

    const res = await accept({ token: second.token, name: 'Cook', password: PASSWORD });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ staff: { role: 'counter' } });
  });

  it('two invites to the same email at once: never two open invites; a loser gets CONFLICT', async () => {
    const { cookie } = await asAdmin();

    const results = await Promise.all([
      invite(cookie, { email: 'cook@esweet.test', role: 'kitchen' }),
      invite(cookie, { email: 'cook@esweet.test', role: 'counter' }),
    ]);

    for (const res of results) expect([201, 409]).toContain(res.status);
    for (const res of results.filter((r) => r.status === 409)) {
      expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'email' });
    }
    expect(
      await count(
        `select 1 from staff_invites where email = 'cook@esweet.test'
            and accepted_at is null and revoked_at is null`,
      ),
    ).toBe(1);
  });
});

describe('accepting an invite', () => {
  const invited = async (role: 'kitchen' | 'counter' | 'dispatcher' = 'kitchen') => {
    const { cookie } = await asAdmin();
    const res = await invite(cookie, { email: 'cook@esweet.test', role });
    return (await res.json()) as InviteResponse;
  };

  it('sets the password: the new user signs in with it and has the invited role', async () => {
    const { token, invite: inv } = await invited('kitchen');

    const res = await accept({ token, name: 'Ada Cook', password: PASSWORD });

    expect(res.status).toBe(201);
    const { staff } = (await res.json()) as { staff: { id: string } };
    expect(staff).toEqual({
      id: expect.any(String),
      name: 'Ada Cook',
      email: 'cook@esweet.test',
      role: 'kitchen',
    });
    // Accepting doesn't sign in; the new user signs in with the password they just set.
    expect(res.headers.getSetCookie()).toEqual([]);

    const { rows } = await conn.client.query(
      `select a.password from staff_accounts a where a.user_id = $1 and a.provider_id = 'credential'`,
      [staff.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].password).toMatch(/^\$argon2id\$v=19\$m=7168,t=5,p=1\$/);
    expect(rows[0].password).not.toContain(PASSWORD);

    const signIn = await client.signIn('cook@esweet.test', PASSWORD);
    expect(signIn.status).toBe(200);
    expect(await signIn.json()).toMatchObject({ staff: { id: staff.id, role: 'kitchen' } });

    expect(await auditRows('staff_user', staff.id)).toEqual([
      {
        actor_id: staff.id,
        actor_role: 'kitchen',
        action: 'staff_user.created',
        entity_type: 'staff_user',
        entity_id: staff.id,
        before: null,
        after: { email: '[changed]', name: '[changed]', role: 'kitchen', inviteId: inv.id },
      },
    ]);
  });

  it('a replayed invite is INVITE_INVALID, and there is still one user', async () => {
    const { token } = await invited();
    expect((await accept({ token, name: 'Ada Cook', password: PASSWORD })).status).toBe(201);

    const replay = await accept({ token, name: 'Someone Else', password: 'Other#Pass99' });

    expect(replay.status).toBe(400);
    expect(await errorOf(replay)).toMatchObject({ code: 'INVITE_INVALID', field: null });
    expect(await count(`select 1 from staff_users where email = 'cook@esweet.test'`)).toBe(1);
    // The replay didn't change the first user's password.
    expect((await client.signIn('cook@esweet.test', 'Other#Pass99')).status).toBe(401);
    expect((await client.signIn('cook@esweet.test', PASSWORD)).status).toBe(200);
  });

  it('an expired invite is INVITE_INVALID, creates nobody and stays unaccepted', async () => {
    const { token, invite: inv } = await invited();
    await conn.client.query(
      `update staff_invites set created_at = now() - interval '48 hours 1 second', expires_at = now() - interval '1 second' where id = $1`,
      [inv.id],
    );

    const res = await accept({ token, name: 'Ada Cook', password: PASSWORD });

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'INVITE_INVALID' });
    expect(await count(`select 1 from staff_users where email = 'cook@esweet.test'`)).toBe(0);
    expect(await count('select 1 from staff_invites where accepted_at is not null')).toBe(0);
  });

  it('an unknown token is INVITE_INVALID', async () => {
    await invited();

    const res = await accept({
      token: 'A'.repeat(43),
      name: 'Ada Cook',
      password: PASSWORD,
    });

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'INVITE_INVALID' });
  });

  it('two people accepting the same invite at once: exactly one account', async () => {
    const { token } = await invited();

    const results = await Promise.all([
      accept({ token, name: 'First Cook', password: PASSWORD }),
      accept({ token, name: 'Second Cook', password: 'Other#Pass99' }),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([201, 400]);
    expect(await count(`select 1 from staff_users where email = 'cook@esweet.test'`)).toBe(1);
    expect(await count(`select 1 from staff_accounts`)).toBe(2); // the admin and the cook
  });

  it('a password that breaks the rules is a VALIDATION_ERROR, and the invite stays usable', async () => {
    const { token } = await invited();

    const weak = await accept({ token, name: 'Ada Cook', password: 'password' });

    expect(weak.status).toBe(422);
    expect(await errorOf(weak)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'password' });
    expect((await accept({ token, name: 'Ada Cook', password: PASSWORD })).status).toBe(201);
  });

  it('if the email became staff meanwhile, it is EMAIL_TAKEN and the invite is not used up', async () => {
    const { token, invite: inv } = await invited();
    await createAdmin(conn.db, { email: 'cook@esweet.test', name: 'Owner', password: PASSWORD });

    const res = await accept({ token, name: 'Ada Cook', password: PASSWORD });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'EMAIL_TAKEN' });
    const { rows } = await conn.client.query(
      'select accepted_at from staff_invites where id = $1',
      [inv.id],
    );
    expect(rows[0].accepted_at).toBeNull();
    expect(await auditRows('staff_invite', inv.id)).toHaveLength(1); // only "created"
  });

  it('needs our own origin (CSRF)', async () => {
    const { token } = await invited();

    const res = await accept(
      { token, name: 'Ada Cook', password: PASSWORD },
      { origin: 'https://evil.example' },
    );

    expect(res.status).toBe(403);
    expect(await count(`select 1 from staff_users where email = 'cook@esweet.test'`)).toBe(0);
  });
});

describe('createAdmin (the admin:create script)', () => {
  it('creates an admin who can sign in; the password is stored only as an Argon2id hash; audited as the system', async () => {
    const { id } = await createAdmin(conn.db, {
      email: ' Owner@Esweet.TEST ',
      name: 'Owner',
      password: PASSWORD,
    });

    const { rows } = await conn.client.query(
      `select u.email, u.role, a.password from staff_users u
         join staff_accounts a on a.user_id = u.id and a.provider_id = 'credential'
        where u.id = $1`,
      [id],
    );
    expect(rows).toEqual([
      {
        email: 'owner@esweet.test',
        role: 'admin',
        password: expect.stringMatching(/^\$argon2id\$/),
      },
    ]);
    expect((await client.signIn('owner@esweet.test', PASSWORD)).status).toBe(200);

    expect(await auditRows('staff_user', id)).toEqual([
      {
        actor_id: null,
        actor_role: 'system',
        action: 'staff_user.created',
        entity_type: 'staff_user',
        entity_id: id,
        before: null,
        after: { email: '[changed]', name: '[changed]', role: 'admin' },
      },
    ]);
  });

  it('refuses an email that is already staff, whatever its case: EMAIL_TAKEN', async () => {
    await createAdmin(conn.db, { email: 'owner@esweet.test', name: 'Owner', password: PASSWORD });

    await expect(
      createAdmin(conn.db, { email: 'OWNER@esweet.test', name: 'Again', password: PASSWORD }),
    ).rejects.toMatchObject({ code: 'EMAIL_TAKEN', field: 'email' });
    expect(await count('select 1 from staff_users')).toBe(1);
  });

  it('refuses a password that breaks the rules, and a malformed email', async () => {
    await expect(
      createAdmin(conn.db, { email: 'owner@esweet.test', name: 'Owner', password: 'password' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', field: 'password' });
    await expect(
      createAdmin(conn.db, { email: 'not-an-email', name: 'Owner', password: PASSWORD }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', field: 'email' });
    expect(await count('select 1 from staff_users')).toBe(0);
  });
});
