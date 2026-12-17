import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src';
import { runSeed } from '../../db/seed';
import { lagosDate } from '../../src/shared/time';
import { connect, type Connection } from './harness';
import { testDatabaseUrl } from './database-url';

const env = { APP_ENV: 'local', HYPERDRIVE: { connectionString: testDatabaseUrl() } };
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };

type MenuOption = { id: string; name: string; priceKobo: number; available: boolean };
type MenuGroup = {
  id: string;
  slug: string;
  label: string;
  min: number;
  max: number | null;
  options: MenuOption[];
};
type Menu = { categories: { items: { slug: string; optionGroups: MenuGroup[] }[] }[] };

let conn: Connection;
beforeAll(async () => {
  conn = await connect();
});

const clean = () =>
  conn.client.query('truncate option_groups, menu_items, categories, store_settings cascade');
beforeEach(async () => {
  await clean();
  await runSeed(conn.db);
});
// Leave the database as a fresh migration does: no menu, and the default settings row.
afterAll(async () => {
  await clean();
  const migration = readdirSync('db/migrations').find((name) =>
    name.endsWith('_store_settings_default_row.sql'),
  )!;
  await conn.client.query(readFileSync(`db/migrations/${migration}`, 'utf8'));
  await conn.end();
});

const query = <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  conn.client.query<T>(sql, params).then((r) => r.rows);

const group = async (slug: string, label: string, min: number, max: number | null) =>
  (
    await query<{ id: string }>(
      `insert into option_groups (slug, label, min_picks, max_picks)
       values ($1, $2, $3, $4) returning id`,
      [slug, label, min, max],
    )
  )[0]!.id;

const option = async (groupId: string, slug: string, name: string, price: number, sort = 0) =>
  (
    await query<{ id: string }>(
      `insert into menu_options (group_id, slug, name, price_kobo, sort_order)
       values ($1, $2, $3, $4, $5) returning id`,
      [groupId, slug, name, price, sort],
    )
  )[0]!.id;

const attach = (itemSlug: string, groupId: string, sort: number) =>
  query(
    `insert into menu_item_option_groups (menu_item_id, group_id, sort_order)
     select id, $2, $3 from menu_items where slug = $1`,
    [itemSlug, groupId, sort],
  );

const menu = async (): Promise<Menu> => {
  const res = await buildApp().request('/api/menu', {}, env, ctx as never);
  expect(res.status).toBe(200);
  return (await res.json()) as Menu;
};
const itemOf = async (slug: string) =>
  (await menu()).categories.flatMap((c) => c.items).find((i) => i.slug === slug)!;

/** Protein (pick 1) and Sides (up to 3) on jollof, Protein only on fried rice. */
const plateSetup = async () => {
  const protein = await group('protein', 'Protein', 1, 1);
  const sides = await group('sides', 'Sides', 0, 3);
  const ids = {
    protein,
    sides,
    chicken: await option(protein, 'chicken', 'Chicken', 0, 1),
    turkey: await option(protein, 'turkey', 'Turkey', 50_000, 2),
    dodo: await option(sides, 'dodo', 'Dodo', 50_000, 1),
    moinMoin: await option(sides, 'moin-moin', 'Moin-moin', 100_000, 2),
  };
  // Sides listed before Protein on jollof: the dish's own order wins over the groups' slugs.
  await attach('jollof-rice', sides, 2);
  await attach('jollof-rice', protein, 1);
  await attach('fried-rice', protein, 1);
  return ids;
};

describe('GET /api/menu: plate options', () => {
  it('lists each dish’s groups in its order, options in theirs, prices in kobo', async () => {
    const ids = await plateSetup();

    expect((await itemOf('jollof-rice')).optionGroups).toEqual([
      {
        id: ids.protein,
        slug: 'protein',
        label: 'Protein',
        min: 1,
        max: 1,
        options: [
          { id: ids.chicken, name: 'Chicken', priceKobo: 0, available: true },
          { id: ids.turkey, name: 'Turkey', priceKobo: 50_000, available: true },
        ],
      },
      {
        id: ids.sides,
        slug: 'sides',
        label: 'Sides',
        min: 0,
        max: 3,
        options: [
          { id: ids.dodo, name: 'Dodo', priceKobo: 50_000, available: true },
          { id: ids.moinMoin, name: 'Moin-moin', priceKobo: 100_000, available: true },
        ],
      },
    ]);
    expect((await itemOf('fried-rice')).optionGroups.map((g) => g.slug)).toEqual(['protein']);
  });

  it('dishes with no groups get an empty optionGroups; the rest of the menu is unchanged', async () => {
    const before = await menu();
    await plateSetup();
    const after = await menu();

    expect((await itemOf('chapman')).optionGroups).toEqual([]);
    // Every other field of every item, compared whole.
    const withoutOptions = (m: Menu) =>
      m.categories.flatMap((c) => c.items.map((item) => ({ ...item, optionGroups: [] })));
    expect(withoutOptions(after)).toEqual(withoutOptions(before));
    expect(withoutOptions(after).length).toBeGreaterThan(10);
  });

  it('an option sold out today is listed as unavailable; yesterday’s is available again', async () => {
    const ids = await plateSetup();
    const today = lagosDate(new Date());
    await query(`update menu_options set sold_out_on = $2 where id = $1`, [ids.turkey, today]);
    await query(`update menu_options set sold_out_on = '2000-01-01' where id = $1`, [ids.dodo]);

    const groups = (await itemOf('jollof-rice')).optionGroups;
    const available = Object.fromEntries(
      groups.flatMap((g) => g.options.map((o) => [o.name, o.available])),
    );

    expect(available).toEqual({ Chicken: true, Turkey: false, Dodo: true, 'Moin-moin': true });
  });

  it('hides archived options and archived groups', async () => {
    const ids = await plateSetup();
    await query(`update menu_options set archived_at = now() where id = $1`, [ids.turkey]);
    await query(`update option_groups set archived_at = now() where id = $1`, [ids.sides]);

    const groups = (await itemOf('jollof-rice')).optionGroups;

    expect(groups.map((g) => [g.slug, g.options.map((o) => o.name)])).toEqual([
      ['protein', ['Chicken']],
    ]);
  });

  it('a group whose options are all archived is still listed, with no options', async () => {
    const ids = await plateSetup();
    await query(`update menu_options set archived_at = now() where group_id = $1`, [ids.sides]);

    const sides = (await itemOf('jollof-rice')).optionGroups.find((g) => g.slug === 'sides')!;

    expect(sides.options).toEqual([]);
  });

  it('a group with no limit has max null', async () => {
    const extras = await group('extras', 'Extras', 0, null);
    await option(extras, 'egg', 'Boiled egg', 30_000);
    await attach('jollof-rice', extras, 1);

    expect((await itemOf('jollof-rice')).optionGroups[0]).toMatchObject({ min: 0, max: null });
  });
});

describe('option tables refuse bad data', () => {
  const refused = async (sql: string, params: unknown[] = []) =>
    expect(conn.client.query(sql, params)).rejects.toThrow();

  it('max below min, a max of 0 and a negative min are refused', async () => {
    await refused(
      `insert into option_groups (slug, label, min_picks, max_picks) values ('a', 'A', 2, 1)`,
    );
    await refused(
      `insert into option_groups (slug, label, min_picks, max_picks) values ('b', 'B', 0, 0)`,
    );
    await refused(`insert into option_groups (slug, label, min_picks) values ('c', 'C', -1)`);
  });

  it('a negative option price is refused; ₦0 is allowed', async () => {
    const g = await group('protein', 'Protein', 1, 1);
    await refused(
      `insert into menu_options (group_id, slug, name, price_kobo) values ($1, 'x', 'X', -1)`,
      [g],
    );
    await expect(option(g, 'chicken', 'Chicken', 0)).resolves.toBeTruthy();
  });

  it('slugs are unique: group slugs overall, option slugs within a group', async () => {
    const protein = await group('protein', 'Protein', 1, 1);
    const sides = await group('sides', 'Sides', 0, 3);
    await option(protein, 'egg', 'Egg', 0);

    await refused(`insert into option_groups (slug, label) values ('protein', 'Again')`);
    await refused(
      `insert into menu_options (group_id, slug, name, price_kobo) values ($1, 'egg', 'Egg', 0)`,
      [protein],
    );
    await expect(option(sides, 'egg', 'Egg', 30_000)).resolves.toBeTruthy();
  });

  it('a group is attached to a dish at most once', async () => {
    const g = await group('protein', 'Protein', 1, 1);
    await attach('jollof-rice', g, 1);

    await expect(attach('jollof-rice', g, 2)).rejects.toThrow();
  });
});
