import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src';
import { runSeed } from '../../db/seed';
import { getStore } from '../../src/modules/settings';
import { fixedClock, lagosDate } from '../../src/shared/time';
import { connect, type Connection } from './harness';
import { testDatabaseUrl } from './database-url';

const env = { APP_ENV: 'local', HYPERDRIVE: { connectionString: testDatabaseUrl() } };
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
const get = (path: string) => buildApp().request(path, {}, env, ctx as never);

let conn: Connection;
beforeAll(async () => {
  conn = await connect();
});
afterAll(() => conn.end());

const clean = async () => {
  await conn.client.query('truncate menu_items, categories, store_settings cascade');
};
beforeEach(async () => {
  await clean();
  await runSeed(conn.db);
});
// Leave the database as a fresh migration does: no menu, and the default settings row (later test
// files may rely on the row being there).
afterAll(async () => {
  await clean();
  await conn.client.query(readFileSync(`db/migrations/${defaultRowMigration()}`, 'utf8'));
});

describe('seed', () => {
  it('charges a pack for everything except drinks', async () => {
    const { rows } = await conn.client.query(
      `select c.slug, bool_and(i.needs_pack) as all_pack, bool_or(i.needs_pack) as any_pack
         from menu_items i join categories c on c.id = i.category_id
        group by c.slug order by c.slug`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.slug, [r.all_pack, r.any_pack]]))).toEqual({
      drinks: [false, false],
      'grills-protein': [true, true],
      'rice-dishes': [true, true],
      sides: [true, true],
      'soups-swallow': [true, true],
    });
  });

  it('is safe to run twice and keeps what staff changed', async () => {
    await conn.client.query(
      `update menu_items set sold_out_on = '2099-01-01' where slug = 'jollof-rice'`,
    );
    await runSeed(conn.db);
    const { rows } = await conn.client.query('select count(*)::int as n from menu_items');
    expect(rows[0].n).toBe(18);
    const sold = await conn.client.query(
      `select sold_out_on::text as d from menu_items where slug = 'jollof-rice'`,
    );
    expect(sold.rows[0].d).toBe('2099-01-01');
  });
});

describe('seed and store settings', () => {
  it('does not undo what staff changed in the settings', async () => {
    await conn.client.query(
      'update store_settings set ordering_paused = true, delivery_fee_kobo = 150000',
    );
    await runSeed(conn.db);
    const { rows } = await conn.client.query(
      'select ordering_paused, delivery_fee_kobo::int as fee from store_settings',
    );
    expect(rows).toEqual([{ ordering_paused: true, fee: 150000 }]);
  });
});

// Found by name, so the test survives renumbering when migrations are regenerated.
function defaultRowMigration(): string {
  return readdirSync('db/migrations').find((name) =>
    name.endsWith('_store_settings_default_row.sql'),
  )!;
}

describe('a new environment', () => {
  // Puts the settings row back exactly as the migration leaves it.
  const asMigrated = async () => {
    await conn.client.query('truncate store_settings');
    await conn.client.query(readFileSync(`db/migrations/${defaultRowMigration()}`, 'utf8'));
  };

  it('answers GET /api/store before any seed: paused and closed, not an error', async () => {
    await asMigrated();
    const res = await get('/api/store');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      open: false,
      paused: true,
      packUnitFeeKobo: 0,
      deliveryFeeKobo: 0,
      todayHours: null,
    });
  });

  it('gets the sample settings from the seed while the row is untouched', async () => {
    await asMigrated();
    await runSeed(conn.db);
    expect(await (await get('/api/store')).json()).toMatchObject({
      paused: false,
      packUnitFeeKobo: 40000,
    });
  });

  it('keeps hours staff set even while still paused with no fees', async () => {
    await asMigrated();
    await conn.client.query(
      `update store_settings set opening_hours = opening_hours || '{"mon":{"open":"09:00","close":"17:00"}}'`,
    );
    await runSeed(conn.db);
    const { rows } = await conn.client.query(
      `select ordering_paused, opening_hours->'mon'->>'open' as mon from store_settings`,
    );
    expect(rows).toEqual([{ ordering_paused: true, mon: '09:00' }]);
  });
});

describe('GET /api/menu', () => {
  it('returns categories with items, prices in kobo, and is never cached', async () => {
    const res = await get('/api/menu');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      categories: {
        slug: string;
        items: { slug: string; priceKobo: number; soldOutToday: boolean }[];
      }[];
    };
    expect(body.categories.map((c) => c.slug)).toEqual([
      'rice-dishes',
      'soups-swallow',
      'grills-protein',
      'sides',
      'drinks',
    ]);
    expect(body.categories[0]!.items[0]).toMatchObject({
      slug: 'jollof-rice',
      priceKobo: 250000,
      soldOutToday: false,
    });
  });

  it('hides archived items and drops a category left empty', async () => {
    await conn.client.query(
      `update menu_items set archived_at = now() where slug in ('chapman','zobo','water')`,
    );
    const body = (await (await get('/api/menu')).json()) as { categories: { slug: string }[] };
    expect(body.categories.map((c) => c.slug)).not.toContain('drinks');
  });

  it('shows soldOutToday for today in Lagos only', async () => {
    const today = lagosDate(new Date());
    await conn.client.query(`update menu_items set sold_out_on = $1 where slug = 'egusi-soup'`, [
      today,
    ]);
    await conn.client.query(
      `update menu_items set sold_out_on = '2000-01-01' where slug = 'efo-riro'`,
    );
    const body = (await (await get('/api/menu')).json()) as {
      categories: { items: { slug: string; soldOutToday: boolean }[] }[];
    };
    const items = body.categories.flatMap((c) => c.items);
    expect(items.find((i) => i.slug === 'egusi-soup')!.soldOutToday).toBe(true);
    expect(items.find((i) => i.slug === 'efo-riro')!.soldOutToday).toBe(false);
  });
});

describe('GET /api/store', () => {
  it('reports fees and today’s hours, uncached', async () => {
    const res = await get('/api/store');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      paused: false,
      packUnitFeeKobo: 40000,
      deliveryFeeKobo: 100000,
      timezone: 'Africa/Lagos',
    });
  });

  it('is not open while paused, and shows the change at once', async () => {
    await conn.client.query('update store_settings set ordering_paused = true');
    const body = (await (await get('/api/store')).json()) as { open: boolean; paused: boolean };
    expect(body).toMatchObject({ open: false, paused: true });
  });

  it('answers 500 INTERNAL_ERROR when the settings row was deleted', async () => {
    await conn.client.query('truncate store_settings');
    const res = await get('/api/store');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });
});

describe('getStore with a fixed clock', () => {
  // Seeded hours: Monday 10:00 to 21:00 Lagos. 2026-12-07 is a Monday; Lagos is UTC+1.
  const store = (iso: string) => getStore(conn.db, fixedClock(new Date(iso)));

  it('is open inside the hours and closed outside them', async () => {
    expect(await store('2026-12-07T09:00:00Z')).toMatchObject({
      open: true,
      todayHours: { open: '10:00', close: '21:00' },
    });
    expect(await store('2026-12-07T08:59:00Z')).toMatchObject({ open: false });
    expect(await store('2026-12-07T20:00:00Z')).toMatchObject({ open: false });
  });

  it('is closed inside the hours while paused', async () => {
    await conn.client.query('update store_settings set ordering_paused = true');
    expect(await store('2026-12-07T12:00:00Z')).toMatchObject({ open: false, paused: true });
  });
});

describe('damaged data', () => {
  it('answers 500 INTERNAL_ERROR, without internals, when the stored hours are invalid', async () => {
    await conn.client.query(`update store_settings set opening_hours = '{"mon": "always"}'`);
    const res = await get('/api/store');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(text).not.toMatch(/always|opening_hours|zod/i);
  });
});
