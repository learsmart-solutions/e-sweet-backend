import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connect, type Connection } from './harness';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  errorOf,
  resetCustomerTables,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';

// Commits for real through the app; every test starts from empty customer tables (addresses go
// with users: ON DELETE CASCADE).
let conn: Connection;
let email: FakeEmail;
let client: CustomerClient;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  email = new FakeEmail();
  client = customerClient({ email, google: new FakeGoogle() });
});
afterAll(async () => {
  if (conn) await resetCustomerTables(conn.client);
  await conn?.end();
});

type Address = {
  id: string;
  label: string;
  street: string;
  area: string;
  state: string;
  directions: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

const HOME = {
  label: 'Home',
  street: '20A Idiroko Road',
  area: 'Sango Otta',
  state: 'Ogun',
  directions: 'Opposite the red container',
};
const WORK = { label: 'Work', street: '12 Ota Road', area: 'Ota', state: 'Ogun' };

/** A signed-in customer whose profile is complete (names and a phone). */
const completeCustomer = async (c: CustomerClient = client) => {
  const who = await verifiedCustomer(c, email);
  const res = await c.updateMe(who.cookie, {
    firstName: 'Ada',
    lastName: 'Obi',
    phone: '08031234567',
  });
  expect(res.status).toBe(200);
  return who;
};

const list = (cookie: string, c: CustomerClient = client) =>
  c.call('GET', '/me/addresses', { cookie });
const listOf = async (cookie: string) =>
  ((await (await list(cookie)).json()) as { addresses: Address[] }).addresses;
const add = (cookie: string, body: unknown, c: CustomerClient = client) =>
  c.call('POST', '/me/addresses', { cookie, body });
const added = async (cookie: string, body: unknown) => {
  const res = await add(cookie, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Address;
};
const patch = (cookie: string, id: string, body: unknown) =>
  client.call('PATCH', `/me/addresses/${id}`, { cookie, body });
const remove = (cookie: string, id: string) =>
  client.call('DELETE', `/me/addresses/${id}`, { cookie });
const defaultsOf = async (userId: string) =>
  (
    await conn.client.query<{ n: number }>(
      'select count(*)::int as n from addresses where user_id = $1 and is_default',
      [userId],
    )
  ).rows[0]!.n;

describe('who may use the address routes', () => {
  it('needs a session', async () => {
    expect((await client.call('GET', '/me/addresses')).status).toBe(401);
    expect((await client.call('POST', '/me/addresses', { body: HOME })).status).toBe(401);
  });

  it('needs a complete profile: PROFILE_INCOMPLETE until names and a phone are set', async () => {
    const who = await verifiedCustomer(client, email);

    for (const res of [await list(who.cookie), await add(who.cookie, HOME)]) {
      expect(res.status).toBe(403);
      expect((await errorOf(res)).code).toBe('PROFILE_INCOMPLETE');
    }
  });

  it('with REQUIRE_PHONE_VERIFIED=true, an unverified phone is not enough', async () => {
    const strict = customerClient(
      { email, google: new FakeGoogle() },
      { REQUIRE_PHONE_VERIFIED: 'true' },
    );
    const who = await completeCustomer(strict);

    const res = await add(who.cookie, HOME, strict);

    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('PROFILE_INCOMPLETE');
  });

  it('writes need our own origin (CSRF)', async () => {
    const who = await completeCustomer();
    const res = await client.call('POST', '/me/addresses', {
      cookie: who.cookie,
      body: HOME,
      origin: 'https://evil.test',
      secFetchSite: 'cross-site',
    });
    expect(res.status).toBe(403);
    expect(await listOf(who.cookie)).toEqual([]);
  });

  it('answers are never cached', async () => {
    const who = await completeCustomer();
    expect((await list(who.cookie)).headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('GET and POST /me/addresses', () => {
  it('a new customer has none', async () => {
    const who = await completeCustomer();
    const res = await list(who.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ addresses: [] });
  });

  it('saves an address with every field; the first one is the default', async () => {
    const who = await completeCustomer();

    const res = await add(who.cookie, HOME);

    expect(res.status).toBe(201);
    const address = (await res.json()) as Address;
    expect(address).toMatchObject({ ...HOME, isDefault: true });
    expect(address.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(address.createdAt).toISOString()).toBe(address.createdAt);
    expect(await listOf(who.cookie)).toEqual([address]);
  });

  it('the first address is the default even when isDefault is false', async () => {
    const who = await completeCustomer();
    expect((await added(who.cookie, { ...HOME, isDefault: false })).isDefault).toBe(true);
  });

  it('a later address is not the default unless asked; the default is listed first', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);
    const work = await added(who.cookie, WORK);

    expect(work.isDefault).toBe(false);
    expect((await listOf(who.cookie)).map((a) => a.id)).toEqual([home.id, work.id]);
  });

  it('isDefault true on a new address moves the default to it', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);

    const work = await added(who.cookie, { ...WORK, isDefault: true });

    expect(work.isDefault).toBe(true);
    const all = await listOf(who.cookie);
    expect(all.map((a) => [a.id, a.isDefault])).toEqual([
      [work.id, true],
      [home.id, false],
    ]);
  });

  it('trims every field, and stores empty directions as null', async () => {
    const who = await completeCustomer();
    const address = await added(who.cookie, {
      label: '  Home ',
      street: ' 20A Idiroko Road ',
      area: ' Sango Otta',
      state: 'Ogun ',
      directions: '   ',
    });
    expect(address).toMatchObject({
      label: 'Home',
      street: '20A Idiroko Road',
      area: 'Sango Otta',
      state: 'Ogun',
      directions: null,
    });
  });

  it.each([
    ['label', { ...HOME, label: 'x'.repeat(31) }],
    ['label', { ...HOME, label: '   ' }],
    ['street', { ...HOME, street: 'x'.repeat(201) }],
    ['street', { label: 'Home', area: 'Ota', state: 'Ogun' }],
    ['area', { ...HOME, area: '' }],
    ['state', { ...HOME, state: 'x'.repeat(51) }],
    ['directions', { ...HOME, directions: 'x'.repeat(301) }],
  ])('refuses a bad %s with VALIDATION_ERROR on that field', async (field, body) => {
    const who = await completeCustomer();
    const res = await add(who.cookie, body);
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field });
  });

  it('refuses unknown fields (the customer can never pick the user)', async () => {
    const who = await completeCustomer();
    const res = await add(who.cookie, { ...HOME, userId: '00000000-0000-4000-8000-000000000000' });
    expect(res.status).toBe(422);
  });

  it('a customer sees only their own addresses', async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    await added(ada.cookie, HOME);

    expect(await listOf(bola.cookie)).toEqual([]);
  });

  it('saves up to 10; the 11th is ADDRESS_LIMIT_REACHED', async () => {
    const who = await completeCustomer();
    for (let i = 1; i <= 10; i++) await added(who.cookie, { ...WORK, label: `Place ${i}` });

    const res = await add(who.cookie, HOME);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('ADDRESS_LIMIT_REACHED');
    expect(await listOf(who.cookie)).toHaveLength(10);
  });
});

describe('PATCH /me/addresses/{id}', () => {
  it('changes only the fields sent', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);

    const res = await patch(who.cookie, home.id, { street: '21 Idiroko Road' });

    expect(res.status).toBe(200);
    const changed = (await res.json()) as Address;
    expect(changed).toMatchObject({ ...HOME, street: '21 Idiroko Road', isDefault: true });
    expect(changed.updatedAt >= home.updatedAt).toBe(true);
  });

  it('directions can be cleared with null or an empty string', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);
    for (const directions of [null, '']) {
      await patch(who.cookie, home.id, { directions: 'Gate 2' });
      const res = await patch(who.cookie, home.id, { directions });
      expect(((await res.json()) as Address).directions).toBeNull();
    }
  });

  it('isDefault true makes it the default and the old one stops being it', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);
    const work = await added(who.cookie, WORK);

    const res = await patch(who.cookie, work.id, { isDefault: true });

    expect(((await res.json()) as Address).isDefault).toBe(true);
    const byId = Object.fromEntries((await listOf(who.cookie)).map((a) => [a.id, a.isDefault]));
    expect(byId).toEqual({ [home.id]: false, [work.id]: true });
  });

  it('isDefault false on the default leaves no default', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);

    await patch(who.cookie, home.id, { isDefault: false });

    expect((await listOf(who.cookie)).every((a) => !a.isDefault)).toBe(true);
  });

  it("another customer's address is NOT_FOUND, and stays as it was", async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    const home = await added(ada.cookie, HOME);

    const res = await patch(bola.cookie, home.id, { street: 'Somewhere else', isDefault: true });

    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe('NOT_FOUND');
    expect((await listOf(ada.cookie))[0]).toEqual(home);
  });

  it('an empty body, an unknown field or a bad id is a 422', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);
    expect((await patch(who.cookie, home.id, {})).status).toBe(422);
    expect((await patch(who.cookie, home.id, { colour: 'red' })).status).toBe(422);
    expect((await patch(who.cookie, 'not-a-uuid', { label: 'x' })).status).toBe(422);
  });
});

describe('DELETE /me/addresses/{id}', () => {
  it('deletes it: 204, gone from the list, a second delete is NOT_FOUND', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);

    const res = await remove(who.cookie, home.id);

    expect(res.status).toBe(204);
    expect(await listOf(who.cookie)).toEqual([]);
    expect((await remove(who.cookie, home.id)).status).toBe(404);
  });

  it('deleting the default makes the newest remaining address the default', async () => {
    const who = await completeCustomer();
    const home = await added(who.cookie, HOME);
    const older = await added(who.cookie, WORK);
    const newest = await added(who.cookie, { ...WORK, label: 'Mum' });

    await remove(who.cookie, home.id);

    const byId = Object.fromEntries((await listOf(who.cookie)).map((a) => [a.id, a.isDefault]));
    expect(byId).toEqual({ [older.id]: false, [newest.id]: true });
  });

  it("another customer's address is NOT_FOUND and is not deleted", async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    const home = await added(ada.cookie, HOME);

    expect((await remove(bola.cookie, home.id)).status).toBe(404);
    expect(await listOf(ada.cookie)).toHaveLength(1);
  });
});

describe('addresses under concurrent requests', () => {
  it('five new defaults saved at once leave exactly one default', async () => {
    const who = await completeCustomer();
    await added(who.cookie, HOME);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        add(who.cookie, { ...WORK, label: `W${i}`, isDefault: true }),
      ),
    );

    expect(results.every((res) => res.status === 201)).toBe(true);
    expect(await defaultsOf(who.id)).toBe(1);
  });

  it('twelve saved at once stop at 10', async () => {
    const who = await completeCustomer();

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => add(who.cookie, { ...WORK, label: `W${i}` })),
    );

    expect(results.filter((res) => res.status === 201)).toHaveLength(10);
    expect(results.filter((res) => res.status === 409)).toHaveLength(2);
    expect(await listOf(who.cookie)).toHaveLength(10);
    expect(await defaultsOf(who.id)).toBe(1);
  });
});

describe('when the account goes', () => {
  it('its addresses are deleted with it', async () => {
    const who = await completeCustomer();
    await added(who.cookie, HOME);

    await conn.client.query('delete from users where id = $1', [who.id]);

    const { rows } = await conn.client.query('select 1 from addresses where user_id = $1', [
      who.id,
    ]);
    expect(rows).toHaveLength(0);
  });
});
