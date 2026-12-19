import { readFileSync, readdirSync } from 'node:fs';
import type { Client } from 'pg';

/**
 * A fixed menu and open store for the checkout and order tests. Writes commit for real: call
 * restoreMenuAndStore when the file is done.
 */

// Monday 7 Dec 2026, 12:00 in Lagos. The store is open 10:00 to 21:00 every day.
export const NOON = new Date('2026-12-07T11:00:00Z');
export const TODAY = '2026-12-07';
const HOURS = { open: '10:00', close: '21:00' };
export const OPEN_ALL_WEEK = {
  sun: HOURS,
  mon: HOURS,
  tue: HOURS,
  wed: HOURS,
  thu: HOURS,
  fri: HOURS,
  sat: HOURS,
};
export const PACK_FEE = 40000;
export const DELIVERY_FEE = 100000;

export const ID = {
  jollof: '11111111-1111-4111-8111-111111111111',
  coke: '22222222-2222-4222-8222-222222222222',
  suya: '33333333-3333-4333-8333-333333333333',
  oldDish: '44444444-4444-4444-8444-444444444444',
  hiddenDish: '55555555-5555-4555-8555-555555555555',
  unknown: '99999999-9999-4999-8999-999999999999',
};

export const ADDRESS = {
  street: '1 Allen Avenue',
  area: 'Sango Otta',
  state: 'Ogun',
  directions: 'Blue gate',
};

export const deliveryBody = {
  fulfilmentType: 'delivery',
  items: [
    { menuItemId: ID.jollof, quantity: 2 },
    { menuItemId: ID.coke, quantity: 1 },
  ],
  address: ADDRESS,
  kitchenNote: 'Less pepper',
};
// 2 × 250000 + 50000 = 550000; 2 packs × 40000 = 80000; delivery 100000.
export const DELIVERY_TOTAL = 550000 + 80000 + 100000;

/** A fresh menu: two food items, a drink, an archived item and an item in an archived category. */
export const putMenu = async (client: Client) => {
  await client.query('truncate menu_items, categories cascade');
  await client.query(`
    insert into categories (id, slug, name, sort_order, archived_at) values
      ('aaaaaaaa-0000-4000-8000-000000000001', 'mains', 'Mains', 1, null),
      ('aaaaaaaa-0000-4000-8000-000000000002', 'drinks', 'Drinks', 2, null),
      ('aaaaaaaa-0000-4000-8000-000000000003', 'retired', 'Retired', 3, now());
    insert into menu_items (id, slug, category_id, name, price_kobo, needs_pack, archived_at) values
      ('${ID.jollof}', 'jollof', 'aaaaaaaa-0000-4000-8000-000000000001', 'Party jollof rice', 250000, true, null),
      ('${ID.suya}', 'suya', 'aaaaaaaa-0000-4000-8000-000000000001', 'Suya', 300000, true, null),
      ('${ID.coke}', 'coke', 'aaaaaaaa-0000-4000-8000-000000000002', 'Coke', 50000, false, null),
      ('${ID.oldDish}', 'old-dish', 'aaaaaaaa-0000-4000-8000-000000000001', 'Old dish', 100000, true, now()),
      ('${ID.hiddenDish}', 'hidden-dish', 'aaaaaaaa-0000-4000-8000-000000000003', 'Hidden dish', 100000, true, null);
  `);
};

/** Open all week with the test fees, unless told otherwise. */
export const setStore = (client: Client, values: { paused?: boolean; hours?: object } = {}) =>
  client.query(
    `update store_settings set ordering_paused = $1, pack_unit_fee_kobo = $2,
       delivery_fee_kobo = $3, opening_hours = $4`,
    [values.paused ?? false, PACK_FEE, DELIVERY_FEE, JSON.stringify(values.hours ?? OPEN_ALL_WEEK)],
  );

/** Leaves the database as a fresh migration does: no menu, and the default settings row. */
export const restoreMenuAndStore = async (client: Client) => {
  const migration = readdirSync('db/migrations').find((name) =>
    name.endsWith('_store_settings_default_row.sql'),
  )!;
  await client.query('truncate menu_items, categories, store_settings cascade');
  await client.query(readFileSync(`db/migrations/${migration}`, 'utf8'));
};
