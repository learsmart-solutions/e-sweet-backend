import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runSeed } from '../../db/seed';
import { createMenuItem, getMenu, markSoldOut, updateMenuItem } from '../../src/modules/catalog';
import type { AuditActor } from '../../src/modules/audit';
import { MAX_KOBO } from '../../src/shared/money';
import { fixedClock } from '../../src/shared/time';
import { connect, rollbackAfter, type Connection } from './harness';
import { restoreMenuAndStore } from './order-fixtures';
import {
  makeAdmin,
  makeStaff,
  resetStaffTables,
  signedIn,
  staffClient,
  type TestStaff,
} from './staff-app';

// Drives the real app against the test database, so writes commit: every test starts from the
// seed. Staff users and their sessions are made once per file (each costs an Argon2id hash).
// audit_log is append-only, so rows are found by entity id.
let conn: Connection;
const client = staffClient();

let admin: TestStaff;
let adminCookie: string;
const roleCookies: Partial<Record<'chef' | 'attendant' | 'driver', string>> = {};

const resetCatalog = async () => {
  await conn.client.query('truncate menu_items, categories, store_settings cascade');
};

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  admin = await makeAdmin(conn.db);
  adminCookie = await signedIn(client, admin);
  for (const role of ['chef', 'attendant', 'driver'] as const) {
    roleCookies[role] = await signedIn(client, await makeStaff(conn.db, client, role));
  }
}, 120_000);
beforeEach(async () => {
  await resetCatalog();
  await runSeed(conn.db);
});
afterAll(async () => {
  if (conn) {
    // Leave the default settings row a fresh migration makes: later files only update it.
    await restoreMenuAndStore(conn.client);
    await resetStaffTables(conn.client);
  }
  await conn?.end();
});

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; field: string | null } }).error;

const anyCategoryId = async () =>
  (await conn.client.query<{ id: string }>('select id from categories order by slug limit 1'))
    .rows[0]!.id;
const itemBySlug = async (slug: string) =>
  (
    await conn.client.query<{ id: string; price_kobo: string; sold_out_on: string | null }>(
      'select id, price_kobo, sold_out_on::text from menu_items where slug = $1',
      [slug],
    )
  ).rows[0]!;
const auditRows = async (entityId: string) =>
  (
    await conn.client.query<{
      actor_id: string | null;
      actor_role: string;
      action: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    }>(
      'select actor_id, actor_role, action, before, after from audit_log where entity_id = $1 order by id',
      [entityId],
    )
  ).rows;

/** Every admin route, with a body that would be valid, so only the role decides the answer. */
const adminRoutes = async (): Promise<[string, string, unknown?][]> => {
  const categoryId = await anyCategoryId();
  const { id: itemId } = await itemBySlug('jollof-rice');
  return [
    ['GET', '/admin/menu'],
    ['POST', '/admin/categories', { name: 'Soups' }],
    ['PATCH', `/admin/categories/${categoryId}`, { name: 'Renamed' }],
    ['POST', `/admin/categories/${categoryId}/archive`],
    ['POST', `/admin/categories/${categoryId}/restore`],
    ['POST', '/admin/menu-items', { categoryId, name: 'Egusi', priceKobo: 300000 }],
    ['PATCH', `/admin/menu-items/${itemId}`, { priceKobo: 260000 }],
    ['POST', `/admin/menu-items/${itemId}/archive`],
    ['POST', `/admin/menu-items/${itemId}/restore`],
    ['PUT', `/admin/menu-items/${itemId}/sold-out`],
    ['DELETE', `/admin/menu-items/${itemId}/sold-out`],
    ['GET', '/admin/store'],
    ['PATCH', '/admin/store', { orderingPaused: true }],
  ];
};

describe('admin routes refuse everyone but admins', () => {
  it('answers 401 without a session, on every route', async () => {
    for (const [method, path, body] of await adminRoutes()) {
      const res = await client.call(method, path, { body });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('checks the session and role before the body: no 422 for strangers or other roles', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const bad = { priceKobo: 'free' };
    expect((await client.call('PATCH', `/admin/menu-items/${id}`, { body: bad })).status).toBe(401);
    expect((await client.call('PATCH', '/admin/menu-items/not-a-uuid', { body: bad })).status).toBe(
      401,
    );
    expect(
      (
        await client.call('PATCH', `/admin/menu-items/${id}`, {
          body: bad,
          cookie: roleCookies.chef!,
        })
      ).status,
    ).toBe(403);
  });

  it.each(['chef', 'attendant', 'driver'] as const)(
    'answers 403 to a %s user on every route and changes nothing',
    async (role) => {
      const cookie = roleCookies[role]!;
      const before = await itemBySlug('jollof-rice');
      for (const [method, path, body] of await adminRoutes()) {
        const res = await client.call(method, path, { body, cookie });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect((await errorOf(res)).code).toBe('FORBIDDEN');
      }
      expect(await itemBySlug('jollof-rice')).toEqual(before);
      const paused = await conn.client.query('select ordering_paused from store_settings');
      expect(paused.rows[0].ordering_paused).toBe(false);
    },
  );

  it('refuses an admin write sent from another site (CSRF)', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      origin: 'https://evil.example',
      body: { priceKobo: 1 },
    });
    expect(res.status).toBe(403);
    expect((await itemBySlug('jollof-rice')).price_kobo).not.toBe('1');
  });
});

describe('menu items', () => {
  it('creates an item in integer kobo, shows it on the public menu and audits it', async () => {
    const categoryId = await anyCategoryId();
    const res = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      body: {
        categoryId,
        name: 'Asun skewers',
        description: 'Spicy goat skewers.',
        priceKobo: 350000,
        badge: 'New',
        image: 'https://images.esweet.test/asun.jpg',
      },
    });
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: { id: string; slug: string } };
    expect(item).toMatchObject({ slug: 'asun-skewers', priceKobo: 350000, archived: false });

    const stored = await itemBySlug('asun-skewers');
    expect(stored.price_kobo).toBe('350000');

    const menu = (await (await client.call('GET', '/menu')).json()) as {
      categories: { items: { slug: string }[] }[];
    };
    expect(menu.categories.flatMap((c) => c.items).map((i) => i.slug)).toContain('asun-skewers');

    const audit = await auditRows(item.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_id: admin.id,
      actor_role: 'admin',
      action: 'menu_item.created',
      before: null,
      after: expect.objectContaining({ priceKobo: 350000 }),
    });
  });

  it.each([
    ['a fraction of a kobo', 150000.5],
    ['a string', '150000'],
    ['a negative number', -1],
    ['more than MAX_KOBO', MAX_KOBO + 1],
  ])('refuses a price that is %s and changes nothing', async (_label, priceKobo) => {
    const { id, price_kobo } = await itemBySlug('jollof-rice');
    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      body: { priceKobo },
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'priceKobo' });
    expect((await itemBySlug('jollof-rice')).price_kobo).toBe(price_kobo);
    expect(await auditRows(id)).toHaveLength(0);
  });

  it('changes a price and records before and after', async () => {
    const { id, price_kobo } = await itemBySlug('jollof-rice');
    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      body: { priceKobo: 275000 },
    });
    expect(res.status).toBe(200);
    expect((await itemBySlug('jollof-rice')).price_kobo).toBe('275000');

    const [row] = await auditRows(id);
    expect(row!.action).toBe('menu_item.updated');
    expect(row!.before).toMatchObject({ priceKobo: Number(price_kobo) });
    expect(row!.after).toMatchObject({ priceKobo: 275000 });
  });

  it('charges a pack for a new item unless told otherwise, and records the change', async () => {
    const categoryId = await anyCategoryId();
    const created = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      body: { categoryId, name: 'Palm wine', priceKobo: 120000 },
    });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as { item: { id: string; needsPack: boolean } };
    expect(item.needsPack).toBe(true);

    const res = await client.call('PATCH', `/admin/menu-items/${item.id}`, {
      cookie: adminCookie,
      body: { needsPack: false },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { item: { needsPack: boolean } }).item.needsPack).toBe(false);
    // The till reads it from the public menu when an attendant is signed in.
    const menu = (await (await client.call('GET', '/menu')).json()) as {
      categories: { items: { id: string; needsPack: boolean }[] }[];
    };
    const listed = menu.categories.flatMap((c) => c.items).find((i) => i.id === item.id);
    expect(listed?.needsPack).toBe(false);
    const [, updated] = await auditRows(item.id);
    expect(updated).toMatchObject({
      action: 'menu_item.updated',
      before: expect.objectContaining({ needsPack: true }),
      after: expect.objectContaining({ needsPack: false }),
    });
  });

  it('sets and clears an extra portion price, shows it on the public menu, and records it', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const patch = (extraPortionPriceKobo: unknown) =>
      client.call('PATCH', `/admin/menu-items/${id}`, {
        cookie: adminCookie,
        body: { extraPortionPriceKobo },
      });
    const onMenu = async () => {
      const menu = (await (await client.call('GET', '/menu')).json()) as {
        categories: { items: { id: string; extraPortionPriceKobo: number | null }[] }[];
      };
      return menu.categories.flatMap((c) => c.items).find((i) => i.id === id)!
        .extraPortionPriceKobo;
    };
    expect(await onMenu()).toBeNull();

    const res = await patch(120000);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      item: { extraPortionPriceKobo: 120000, customPlate: true },
    });
    expect(await onMenu()).toBe(120000);
    const rows = await auditRows(id);
    expect(rows.at(-1)).toMatchObject({
      before: expect.objectContaining({ extraPortionPriceKobo: null }),
      after: expect.objectContaining({ extraPortionPriceKobo: 120000 }),
    });

    expect((await patch(-1)).status).toBe(422);
    expect((await patch(null)).status).toBe(200);
    expect(await onMenu()).toBeNull();
  });

  it('refuses a needsPack that is not true or false', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      body: { needsPack: 'no' },
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'needsPack' });
  });

  it('audits a rename with the old and new name: menu names are not hidden as personal', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const { rows } = await conn.client.query<{ name: string }>(
      'select name from menu_items where id = $1',
      [id],
    );
    const oldName = rows[0]!.name;

    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      body: { name: 'Party Jollof' },
    });
    expect(res.status).toBe(200);

    const [row] = await auditRows(id);
    expect(row!.before).toMatchObject({ name: oldName });
    expect(row!.after).toMatchObject({ name: 'Party Jollof' });
  });

  it('audits a category rename with the old and new name', async () => {
    const created = await client.call('POST', '/admin/categories', {
      cookie: adminCookie,
      body: { name: 'Swallow' },
    });
    const { category } = (await created.json()) as { category: { id: string } };

    await client.call('PATCH', `/admin/categories/${category.id}`, {
      cookie: adminCookie,
      body: { name: 'Swallow & Soups' },
    });

    const rows = await auditRows(category.id);
    expect(rows.map((r) => r.action)).toEqual(['category.created', 'category.updated']);
    expect(rows[0]!.after).toMatchObject({ name: 'Swallow' });
    expect(rows[1]!.before).toMatchObject({ name: 'Swallow' });
    expect(rows[1]!.after).toMatchObject({ name: 'Swallow & Soups' });
  });

  it('refuses an image that is not an https URL', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const res = await client.call('PATCH', `/admin/menu-items/${id}`, {
      cookie: adminCookie,
      body: { image: 'http://images.esweet.test/a.jpg' },
    });
    expect(res.status).toBe(422);
    expect((await errorOf(res)).field).toBe('image');
  });

  it('refuses a duplicate slug with CONFLICT on slug', async () => {
    const res = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      body: {
        categoryId: await anyCategoryId(),
        name: 'Jollof',
        slug: 'jollof-rice',
        priceKobo: 1,
      },
    });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'slug' });
  });

  it('a slug made from the name that is taken blames the name and says what to do', async () => {
    const { rows } = await conn.client.query<{ name: string }>(
      "select name from menu_items where slug = 'jollof-rice'",
    );
    const res = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      // No slug: it is made from the name, which matches the existing item's slug.
      body: { categoryId: await anyCategoryId(), name: 'Jollof Rice', priceKobo: 1 },
    });
    expect(rows[0]).toBeDefined();
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: 'CONFLICT',
      field: 'name',
      message: 'Something with a similar name exists. Use a different name, or set a slug.',
    });
  });

  it('answers 404 for an unknown item and 422 for a malformed id', async () => {
    const unknown = await client.call(
      'PATCH',
      '/admin/menu-items/00000000-0000-4000-8000-000000000000',
      { cookie: adminCookie, body: { priceKobo: 1 } },
    );
    expect(unknown.status).toBe(404);
    const malformed = await client.call('PATCH', '/admin/menu-items/not-a-uuid', {
      cookie: adminCookie,
      body: { priceKobo: 1 },
    });
    expect(malformed.status).toBe(422);
  });

  it('archives an item (hidden from the public menu, kept in the admin list) and restores it', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const publicSlugs = async () =>
      (
        (await (await client.call('GET', '/menu')).json()) as {
          categories: { items: { slug: string }[] }[];
        }
      ).categories.flatMap((c) => c.items.map((i) => i.slug));

    expect(
      (await client.call('POST', `/admin/menu-items/${id}/archive`, { cookie: adminCookie }))
        .status,
    ).toBe(200);
    expect(await publicSlugs()).not.toContain('jollof-rice');
    const adminList = (await (
      await client.call('GET', '/admin/menu', { cookie: adminCookie })
    ).json()) as { items: { id: string; archived: boolean }[] };
    expect(adminList.items.find((i) => i.id === id)).toMatchObject({ archived: true });

    await client.call('POST', `/admin/menu-items/${id}/restore`, { cookie: adminCookie });
    expect(await publicSlugs()).toContain('jollof-rice');
    expect((await auditRows(id)).map((r) => r.action)).toEqual([
      'menu_item.archived',
      'menu_item.restored',
    ]);
  });
});

describe('categories', () => {
  it('creates, renames and archives a category; archiving hides its items', async () => {
    const created = await client.call('POST', '/admin/categories', {
      cookie: adminCookie,
      body: { name: 'Grills & Wraps', sortOrder: 5 },
    });
    expect(created.status).toBe(201);
    const { category } = (await created.json()) as { category: { id: string; slug: string } };
    expect(category.slug).toBe('grills-wraps');

    const item = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      body: { categoryId: category.id, name: 'Egusi', priceKobo: 300000 },
    });
    expect(item.status).toBe(201);
    const publicBefore = (await (await client.call('GET', '/menu')).json()) as {
      categories: { id: string }[];
    };
    expect(publicBefore.categories.map((c) => c.id)).toContain(category.id);

    const renamed = await client.call('PATCH', `/admin/categories/${category.id}`, {
      cookie: adminCookie,
      body: { name: 'Grills' },
    });
    expect(renamed.status).toBe(200);

    await client.call('POST', `/admin/categories/${category.id}/archive`, { cookie: adminCookie });
    const menu = (await (await client.call('GET', '/menu')).json()) as {
      categories: { id: string; items: { slug: string }[] }[];
    };
    expect(menu.categories.map((c) => c.id)).not.toContain(category.id);
    expect(menu.categories.flatMap((c) => c.items).map((i) => i.slug)).not.toContain('egusi');

    expect((await auditRows(category.id)).map((r) => r.action)).toEqual([
      'category.created',
      'category.updated',
      'category.archived',
    ]);
  });

  it('refuses a new item in an archived category', async () => {
    const categoryId = await anyCategoryId();
    await client.call('POST', `/admin/categories/${categoryId}/archive`, { cookie: adminCookie });
    const res = await client.call('POST', '/admin/menu-items', {
      cookie: adminCookie,
      body: { categoryId, name: 'Late item', priceKobo: 1000 },
    });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).field).toBe('categoryId');
  });
});

describe('sold out today', () => {
  const actor = (): AuditActor => ({ type: 'staff', id: admin.id, role: 'admin' });
  // Lagos is UTC+1 all year: 23:30 Lagos on 6 Dec is 22:30 UTC.
  const lateEvening = fixedClock(new Date('2026-12-06T22:30:00Z'));
  const justBeforeMidnight = fixedClock(new Date('2026-12-06T22:59:00Z'));
  const justAfterMidnight = fixedClock(new Date('2026-12-06T23:01:00Z'));

  const soldOutToday = async (
    db: Parameters<typeof getMenu>[0],
    slug: string,
    clock = lateEvening,
  ) =>
    (await getMenu(db, clock)).categories.flatMap((c) => c.items).find((i) => i.slug === slug)!
      .soldOutToday;

  it('lasts until Lagos midnight and clears itself the next day', async () => {
    const { id } = await itemBySlug('jollof-rice');
    await rollbackAfter(conn.db, async (tx) => {
      await markSoldOut(tx, actor(), id, { clock: lateEvening });
      expect(await soldOutToday(tx, 'jollof-rice', justBeforeMidnight)).toBe(true);
      expect(await soldOutToday(tx, 'jollof-rice', justAfterMidnight)).toBe(false);
    });
  });

  it('marks sold out and undoes it through the API, audited', async () => {
    const { id } = await itemBySlug('jollof-rice');
    const marked = await client.call('PUT', `/admin/menu-items/${id}/sold-out`, {
      cookie: adminCookie,
    });
    expect(marked.status).toBe(200);
    expect(((await marked.json()) as { item: { soldOutToday: boolean } }).item.soldOutToday).toBe(
      true,
    );
    expect((await itemBySlug('jollof-rice')).sold_out_on).not.toBeNull();

    const undone = await client.call('DELETE', `/admin/menu-items/${id}/sold-out`, {
      cookie: adminCookie,
    });
    expect(undone.status).toBe(200);
    expect((await itemBySlug('jollof-rice')).sold_out_on).toBeNull();
    expect((await auditRows(id)).map((r) => r.action)).toEqual([
      'menu_item.sold_out',
      'menu_item.sold_out_cleared',
    ]);
  });
});

describe('audit and the change share one transaction', () => {
  const actor = (): AuditActor => ({ type: 'staff', id: admin.id, role: 'admin' });

  it('rolls the price change back when the audit insert fails', async () => {
    const { id, price_kobo } = await itemBySlug('jollof-rice');
    await rollbackAfter(conn.db, async (tx) => {
      // DDL is transactional in Postgres: this trigger exists only inside this test's transaction.
      await tx.execute(`
        create function pg_temp.fail_audit() returns trigger language plpgsql as $$
        begin raise exception 'audit insert failed (test)'; end $$;
        create trigger fail_audit before insert on audit_log
          for each row execute function pg_temp.fail_audit();
      `);
      await expect(updateMenuItem(tx, actor(), id, { priceKobo: 1 })).rejects.toThrow();
      const { rows } = await tx.execute<{ price_kobo: string }>(
        `select price_kobo from menu_items where id = '${id}'`,
      );
      expect(rows[0]!.price_kobo).toBe(price_kobo);
    });
  });

  it('leaves no audit row when the change itself fails', async () => {
    await rollbackAfter(conn.db, async (tx) => {
      await expect(
        createMenuItem(tx, actor(), {
          categoryId: await anyCategoryId(),
          name: 'Duplicate',
          slug: 'jollof-rice',
          priceKobo: 1000,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const { rows } = await tx.execute<{ n: number }>(
        `select count(*)::int as n from audit_log where action = 'menu_item.created' and after->>'slug' = 'jollof-rice'`,
      );
      expect(rows[0]!.n).toBe(0);
    });
  });
});

describe('store controls', () => {
  it('pauses ordering, changes fees and hours; the public store reflects it at once', async () => {
    const hours = {
      sun: null,
      mon: { open: '09:00', close: '20:00' },
      tue: { open: '09:00', close: '20:00' },
      wed: { open: '09:00', close: '20:00' },
      thu: { open: '09:00', close: '20:00' },
      fri: { open: '09:00', close: '22:00' },
      sat: { open: '11:00', close: '22:00' },
    };
    const res = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: {
        orderingPaused: true,
        packUnitFeeKobo: 25000,
        deliveryFeeKobo: 150000,
        openingHours: hours,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      orderingPaused: true,
      packUnitFeeKobo: 25000,
      deliveryFeeKobo: 150000,
      openingHours: hours,
    });

    const store = (await (await client.call('GET', '/store')).json()) as Record<string, unknown>;
    expect(store).toMatchObject({
      paused: true,
      open: false,
      packUnitFeeKobo: 25000,
      deliveryFeeKobo: 150000,
    });

    // The settings row always has id 1 and audit_log keeps rows from earlier runs: take this admin's.
    const rows = (await auditRows('1')).filter((r) => r.actor_id === admin.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ action: 'store_settings.updated', actor_id: admin.id });
    expect(row!.before).toMatchObject({ orderingPaused: false });
    expect(row!.after).toMatchObject({ orderingPaused: true, deliveryFeeKobo: 150000 });
  });

  it('sets the custom plate photo and takes it off; the public store shows it, audited', async () => {
    const publicImage = async () =>
      ((await (await client.call('GET', '/store')).json()) as { customPlateImage: string | null })
        .customPlateImage;
    expect(await publicImage()).toBeNull();

    for (const image of ['https://images.esweet.test/plate.jpg', null]) {
      const res = await client.call('PATCH', '/admin/store', {
        cookie: adminCookie,
        body: { customPlateImage: image },
      });
      expect(res.status).toBe(200);
      // Only the photo changes.
      expect(await res.json()).toMatchObject({ customPlateImage: image, packUnitFeeKobo: 40000 });
      expect(await publicImage()).toBe(image);
    }

    const rows = (await auditRows('1')).filter((r) => r.actor_id === admin.id);
    expect(rows.at(-2)!.after).toMatchObject({
      customPlateImage: 'https://images.esweet.test/plate.jpg',
    });
    expect(rows.at(-1)!.after).toMatchObject({ customPlateImage: null });
  });

  it('refuses a custom plate photo that is not an https link', async () => {
    const res = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: { customPlateImage: 'http://images.esweet.test/plate.jpg' },
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'customPlateImage',
    });
  });

  // A full, valid week: tests change one day so only that day can be the reason for a refusal.
  const week = {
    sun: null,
    mon: { open: '09:00', close: '20:00' },
    tue: { open: '09:00', close: '20:00' },
    wed: { open: '09:00', close: '20:00' },
    thu: { open: '09:00', close: '20:00' },
    fri: { open: '09:00', close: '20:00' },
    sat: { open: '09:00', close: '20:00' },
  };

  it('refuses closing before opening on one day, naming that day, with a readable message', async () => {
    const res = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: { openingHours: { ...week, mon: { open: '20:00', close: '09:00' } } },
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'openingHours.mon',
      message: 'Closing time must be after opening time.',
    });
  });

  it('accepts 24:00 as a closing time (open until midnight), but not as an opening time', async () => {
    const ok = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: { openingHours: { ...week, fri: { open: '18:00', close: '24:00' } } },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ openingHours: { fri: { close: '24:00' } } });

    const bad = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: { openingHours: { ...week, fri: { open: '24:00', close: '24:00' } } },
    });
    expect(bad.status).toBe(422);
    expect(await errorOf(bad)).toMatchObject({ field: 'openingHours.fri.open' });
  });

  it('lets an admin replace stored hours that no longer parse, and audits the old value as stored', async () => {
    const damaged = { mon: 'nonsense' };
    await conn.client.query('update store_settings set opening_hours = $1', [
      JSON.stringify(damaged),
    ]);
    const res = await client.call('PATCH', '/admin/store', {
      cookie: adminCookie,
      body: { openingHours: week },
    });
    expect(res.status).toBe(200);
    const rows = (await auditRows('1')).filter((r) => r.actor_id === admin.id);
    expect(rows.at(-1)!.before).toMatchObject({ openingHours: damaged });
    expect(rows.at(-1)!.after).toMatchObject({ openingHours: week });
  });

  it.each([
    ['a fractional fee', { deliveryFeeKobo: 100.5 }],
    ['a negative fee', { packUnitFeeKobo: -100 }],
    ['an empty change', {}],
  ])('refuses %s with 422 and changes nothing', async (_label, body) => {
    const res = await client.call('PATCH', '/admin/store', { cookie: adminCookie, body });
    expect(res.status).toBe(422);
    const { rows } = await conn.client.query(
      'select ordering_paused, pack_unit_fee_kobo::int as pack from store_settings',
    );
    expect(rows[0].ordering_paused).toBe(false);
    expect(rows[0].pack).not.toBe(-100);
  });

  it('sends no-store on admin answers', async () => {
    const res = await client.call('GET', '/admin/store', { cookie: adminCookie });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});
