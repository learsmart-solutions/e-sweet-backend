import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listBoard } from '../../src/modules/orders';
import { fixedClock } from '../../src/shared/time';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  errorOf,
  resetCustomerTables,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';
import { connect, type Connection } from './harness';
import {
  ID,
  NOON,
  PACK_FEE,
  TODAY,
  putMenu,
  restoreMenuAndStore,
  setStore,
} from './order-fixtures';

// Jollof (₦2,500) offers Protein (pick 1) and Sides (up to 3); suya and coke offer nothing.
const OPT = {
  chicken: 'bbbbbbbb-0000-4000-8000-000000000001',
  turkey: 'bbbbbbbb-0000-4000-8000-000000000002',
  goat: 'bbbbbbbb-0000-4000-8000-000000000003',
  dodo: 'bbbbbbbb-0000-4000-8000-000000000011',
  moin: 'bbbbbbbb-0000-4000-8000-000000000012',
  egg: 'bbbbbbbb-0000-4000-8000-000000000013',
};
const PROTEIN = 'cccccccc-0000-4000-8000-000000000001';
const SIDES = 'cccccccc-0000-4000-8000-000000000002';

let conn: Connection;
let email: FakeEmail;
let client: CustomerClient;

const putOptions = () =>
  conn.client.query(`
    truncate option_groups cascade;
    insert into option_groups (id, slug, label, min_picks, max_picks) values
      ('${PROTEIN}', 'protein', 'Protein', 1, 1),
      ('${SIDES}', 'sides', 'Sides', 0, 3);
    insert into menu_options (id, group_id, slug, name, price_kobo, sort_order) values
      ('${OPT.chicken}', '${PROTEIN}', 'chicken', 'Chicken', 0, 1),
      ('${OPT.turkey}', '${PROTEIN}', 'turkey', 'Turkey', 50000, 2),
      ('${OPT.goat}', '${PROTEIN}', 'goat', 'Goat meat', 70000, 3),
      ('${OPT.dodo}', '${SIDES}', 'dodo', 'Dodo', 50000, 1),
      ('${OPT.moin}', '${SIDES}', 'moin-moin', 'Moin-moin', 100000, 2),
      ('${OPT.egg}', '${SIDES}', 'egg', 'Boiled egg', 30000, 3);
    insert into menu_item_option_groups (menu_item_id, group_id, sort_order) values
      ('${ID.jollof}', '${PROTEIN}', 1),
      ('${ID.jollof}', '${SIDES}', 2);
  `);

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  await conn.client.query('truncate order_day_numbers');
  await putMenu(conn.client);
  await putOptions();
  await setStore(conn.client);
  email = new FakeEmail();
  client = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
});
afterAll(async () => {
  if (conn) {
    await resetCustomerTables(conn.client);
    await conn.client.query('truncate option_groups cascade');
    await restoreMenuAndStore(conn.client);
  }
  await conn?.end();
});

type QuoteLine = {
  menuItemId: string;
  basePriceKobo: number;
  options: { id: string; groupLabel: string; name: string; priceKobo: number }[];
  note: string | null;
  unitPriceKobo: number;
  quantity: number;
  lineTotalKobo: number;
};
type Quote = { lines: QuoteLine[]; subtotalKobo: number; packCount: number; totalKobo: number };

const quote = (items: object[]) =>
  client.call('POST', '/checkout/quote', { body: { fulfilmentType: 'pickup', items } });

const completeCustomer = async () => {
  const who = await verifiedCustomer(client, email);
  const res = await client.updateMe(who.cookie, {
    firstName: 'Ada',
    lastName: 'Obi',
    phone: '08031234567',
  });
  expect(res.status).toBe(200);
  return who;
};
const placeOrder = (cookie: string, items: object[], key = randomUUID()) =>
  client.call('POST', '/orders', {
    cookie,
    body: { fulfilmentType: 'pickup', items },
    headers: { 'Idempotency-Key': key },
  });

/** Two jollof plates with different picks, and a suya with no options. */
const twoPlates = [
  { menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.turkey, OPT.dodo, OPT.moin] },
  { menuItemId: ID.jollof, quantity: 2, optionIds: [OPT.chicken], note: 'Less pepper' },
  { menuItemId: ID.suya, quantity: 1 },
];
// 250000 + 50000 + 50000 + 100000 = 450000; 2 × 250000 = 500000; suya 300000. 4 packs.
const TWO_PLATES_SUBTOTAL = 450000 + 500000 + 300000;
const TWO_PLATES_TOTAL = TWO_PLATES_SUBTOTAL + 4 * PACK_FEE;

const storedLines = async (code: string) =>
  (
    await conn.client.query<{
      position: number;
      menu_item_id: string;
      unit_price_kobo: string;
      quantity: number;
      note: string | null;
      options: { name: string; group: string; price: number }[] | null;
    }>(
      `select i.position, i.menu_item_id, i.unit_price_kobo, i.quantity, i.note,
              (select json_agg(json_build_object('name', o.name, 'group', o.group_label,
                                                 'price', o.price_kobo) order by o.pick_position)
                 from order_item_options o
                where o.order_id = i.order_id and o.position = i.position) as options
         from order_items i join orders on orders.id = i.order_id
        where orders.code = $1 order by i.position`,
      [code],
    )
  ).rows;

describe('POST /api/checkout/quote with plate options', () => {
  it('prices each plate as dish plus picks and returns the picks, in the menu’s order', async () => {
    const res = await quote(twoPlates);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Quote;
    expect(body.lines[0]).toEqual({
      menuItemId: ID.jollof,
      name: 'Party jollof rice',
      basePriceKobo: 250000,
      options: [
        { id: OPT.turkey, groupLabel: 'Protein', name: 'Turkey', priceKobo: 50000 },
        { id: OPT.dodo, groupLabel: 'Sides', name: 'Dodo', priceKobo: 50000 },
        { id: OPT.moin, groupLabel: 'Sides', name: 'Moin-moin', priceKobo: 100000 },
      ],
      note: null,
      unitPriceKobo: 450000,
      quantity: 1,
      lineTotalKobo: 450000,
      needsPack: true,
    });
    expect(body.lines[1]).toMatchObject({ unitPriceKobo: 250000, note: 'Less pepper' });
    expect(body).toMatchObject({
      subtotalKobo: TWO_PLATES_SUBTOTAL,
      packCount: 4,
      totalKobo: TWO_PLATES_TOTAL,
    });
  });

  it('ignores prices sent by the client for options', async () => {
    const res = await quote([
      {
        menuItemId: ID.jollof,
        quantity: 1,
        optionIds: [OPT.goat],
        options: [{ id: OPT.goat, priceKobo: 1 }],
        unitPriceKobo: 1,
      },
    ]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Quote).lines[0]!.unitPriceKobo).toBe(320000);
  });

  it('refuses a plate with no protein: OPTIONS_INVALID on that line', async () => {
    const res = await quote([
      { menuItemId: ID.suya, quantity: 1 },
      { menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.dodo] },
    ]);
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'OPTIONS_INVALID',
      field: 'items.1.optionIds',
    });
  });

  it('refuses a plate sent without optionIds once its dish requires a pick', async () => {
    const res = await quote([{ menuItemId: ID.jollof, quantity: 1 }]);
    expect(res.status).toBe(422);
    expect((await errorOf(res)).code).toBe('OPTIONS_INVALID');
  });

  it('refuses four sides, and options on a dish that offers none', async () => {
    const fourSides = await quote([
      {
        menuItemId: ID.jollof,
        quantity: 1,
        optionIds: [OPT.chicken, OPT.dodo, OPT.moin, OPT.egg, OPT.turkey],
      },
    ]);
    expect(fourSides.status).toBe(422);
    const onSuya = await quote([{ menuItemId: ID.suya, quantity: 1, optionIds: [OPT.dodo] }]);
    expect(onSuya.status).toBe(422);
    expect((await errorOf(onSuya)).code).toBe('OPTIONS_INVALID');
  });

  it('an option sold out today is ITEM_UNAVAILABLE; one sold out yesterday is fine', async () => {
    await conn.client.query(`update menu_options set sold_out_on = $2 where id = $1`, [
      OPT.turkey,
      TODAY,
    ]);
    await conn.client.query(`update menu_options set sold_out_on = '2026-12-06' where id = $1`, [
      OPT.dodo,
    ]);

    const turkey = await quote([{ menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.turkey] }]);
    expect(turkey.status).toBe(409);
    expect(await errorOf(turkey)).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
      field: 'items.0.optionIds',
    });
    const dodo = await quote([
      { menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.chicken, OPT.dodo] },
    ]);
    expect(dodo.status).toBe(200);
  });

  it('archived options and archived groups can no longer be picked', async () => {
    await conn.client.query(`update menu_options set archived_at = now() where id = $1`, [
      OPT.goat,
    ]);
    await conn.client.query(`update option_groups set archived_at = now() where id = $1`, [SIDES]);

    const goat = await quote([{ menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.goat] }]);
    expect((await errorOf(goat)).code).toBe('OPTIONS_INVALID');
    const side = await quote([
      { menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.chicken, OPT.dodo] },
    ]);
    expect((await errorOf(side)).code).toBe('OPTIONS_INVALID');
    // With Sides archived, jollof needs only its protein.
    const plain = await quote([{ menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.chicken] }]);
    expect(plain.status).toBe(200);
  });
});

describe('POST /api/orders with plate options', () => {
  it('stores each plate as its own line, with copies of its picks; the total matches the quote', async () => {
    const who = await completeCustomer();
    const quoted = (await (await quote(twoPlates)).json()) as Quote;

    const res = await placeOrder(who.cookie, twoPlates);

    expect(res.status).toBe(201);
    const order = (await res.json()) as { code: string; totalKobo: number };
    expect(order.totalKobo).toBe(quoted.totalKobo);
    expect(order.totalKobo).toBe(TWO_PLATES_TOTAL);
    expect(await storedLines(order.code)).toEqual([
      {
        position: 0,
        menu_item_id: ID.jollof,
        unit_price_kobo: '450000',
        quantity: 1,
        note: null,
        options: [
          { name: 'Turkey', group: 'Protein', price: 50000 },
          { name: 'Dodo', group: 'Sides', price: 50000 },
          { name: 'Moin-moin', group: 'Sides', price: 100000 },
        ],
      },
      {
        position: 1,
        menu_item_id: ID.jollof,
        unit_price_kobo: '250000',
        quantity: 2,
        note: 'Less pepper',
        options: [{ name: 'Chicken', group: 'Protein', price: 0 }],
      },
      {
        position: 2,
        menu_item_id: ID.suya,
        unit_price_kobo: '300000',
        quantity: 1,
        note: null,
        options: null,
      },
    ]);
  });

  it('a retry with the same key returns the same order and stores nothing twice', async () => {
    const who = await completeCustomer();
    const key = randomUUID();

    const first = (await (await placeOrder(who.cookie, twoPlates, key)).json()) as { code: string };
    const again = await placeOrder(who.cookie, twoPlates, key);

    expect(again.status).toBe(200);
    expect(((await again.json()) as { code: string }).code).toBe(first.code);
    const counts = await conn.client.query(
      `select (select count(*) from orders)::int as orders,
              (select count(*) from order_items)::int as items,
              (select count(*) from order_item_options)::int as picks`,
    );
    expect(counts.rows[0]).toEqual({ orders: 1, items: 3, picks: 4 });
  });

  it('the same key with different picks is IDEMPOTENCY_KEY_REUSED', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    await placeOrder(who.cookie, twoPlates, key);

    const changed = twoPlates.map((line, i) =>
      i === 0 ? { ...line, optionIds: [OPT.goat] } : line,
    );
    const res = await placeOrder(who.cookie, changed, key);

    expect(res.status).toBe(422);
    expect((await errorOf(res)).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('charges today’s option price, and the order keeps it after the price changes again', async () => {
    const who = await completeCustomer();
    const plate = [{ menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.turkey] }];
    await quote(plate);
    await conn.client.query(`update menu_options set price_kobo = 60000 where id = $1`, [
      OPT.turkey,
    ]);

    const order = (await (await placeOrder(who.cookie, plate)).json()) as {
      code: string;
      totalKobo: number;
    };
    await conn.client.query(
      `update menu_options set price_kobo = 99000, name = 'Renamed' where id = $1`,
      [OPT.turkey],
    );
    await conn.client.query(`update menu_options set archived_at = now() where id = $1`, [
      OPT.turkey,
    ]);

    expect(order.totalKobo).toBe(250000 + 60000 + PACK_FEE);
    expect((await storedLines(order.code))[0]).toMatchObject({
      unit_price_kobo: '310000',
      options: [{ name: 'Turkey', group: 'Protein', price: 60000 }],
    });
  });

  it('a refused plate stores no order at all', async () => {
    const who = await completeCustomer();

    const res = await placeOrder(who.cookie, [
      { menuItemId: ID.suya, quantity: 1 },
      { menuItemId: ID.jollof, quantity: 1, optionIds: [OPT.dodo] },
    ]);

    expect(res.status).toBe(422);
    const counts = await conn.client.query(
      `select (select count(*) from orders)::int as orders,
              (select count(*) from order_item_options)::int as picks`,
    );
    expect(counts.rows[0]).toEqual({ orders: 0, picks: 0 });
  });

  it('the database refuses a pick for a line that does not exist', async () => {
    const who = await completeCustomer();
    const order = (await (
      await placeOrder(who.cookie, [{ menuItemId: ID.suya, quantity: 1 }])
    ).json()) as { code: string };

    await expect(
      conn.client.query(
        `insert into order_item_options
           (order_id, position, pick_position, option_id, group_label, name, price_kobo)
         select id, 5, 0, $2, 'Protein', 'Chicken', 0 from orders where code = $1`,
        [order.code, OPT.chicken],
      ),
    ).rejects.toThrow();
  });
});

describe('reading orders with plate options', () => {
  const placed = async () => {
    const who = await completeCustomer();
    const res = await placeOrder(who.cookie, twoPlates);
    expect(res.status).toBe(201);
    return { cookie: who.cookie, code: ((await res.json()) as { code: string }).code };
  };

  it('GET /orders/{code} shows each line’s picks (with ids, for reorder) and note', async () => {
    const { cookie, code } = await placed();

    const res = await client.call('GET', `/orders/${code}`, { cookie });

    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: unknown[] }).items;
    expect(items).toEqual([
      {
        menuItemId: ID.jollof,
        name: 'Party jollof rice',
        unitPriceKobo: 450000,
        quantity: 1,
        lineTotalKobo: 450000,
        note: null,
        options: [
          { id: OPT.turkey, groupLabel: 'Protein', name: 'Turkey', priceKobo: 50000 },
          { id: OPT.dodo, groupLabel: 'Sides', name: 'Dodo', priceKobo: 50000 },
          { id: OPT.moin, groupLabel: 'Sides', name: 'Moin-moin', priceKobo: 100000 },
        ],
      },
      {
        menuItemId: ID.jollof,
        name: 'Party jollof rice',
        unitPriceKobo: 250000,
        quantity: 2,
        lineTotalKobo: 500000,
        note: 'Less pepper',
        options: [{ id: OPT.chicken, groupLabel: 'Protein', name: 'Chicken', priceKobo: 0 }],
      },
      {
        menuItemId: ID.suya,
        name: 'Suya',
        unitPriceKobo: 300000,
        quantity: 1,
        lineTotalKobo: 300000,
        note: null,
        options: [],
      },
    ]);
  });

  it('the kitchen board shows each plate’s picks and note under the dish', async () => {
    const { code } = await placed();
    await conn.client.query(
      `update orders set status = 'received', received_at = now() where code = $1`,
      [code],
    );

    const entry = (await listBoard(conn.db)).find((e) => e.code === code)!;

    expect(entry.items).toEqual([
      {
        name: 'Party jollof rice',
        quantity: 1,
        note: null,
        options: [
          { groupLabel: 'Protein', name: 'Turkey' },
          { groupLabel: 'Sides', name: 'Dodo' },
          { groupLabel: 'Sides', name: 'Moin-moin' },
        ],
      },
      {
        name: 'Party jollof rice',
        quantity: 2,
        note: 'Less pepper',
        options: [{ groupLabel: 'Protein', name: 'Chicken' }],
      },
      { name: 'Suya', quantity: 1, note: null, options: [] },
    ]);
  });

  it('an order placed before plate options shows no picks and no notes', async () => {
    const { cookie, code } = await placed();
    // As an order from before the feature: lines only, nothing in order_item_options.
    await conn.client.query(
      `delete from order_item_options using orders
        where orders.id = order_item_options.order_id and orders.code = $1`,
      [code],
    );

    const res = await client.call('GET', `/orders/${code}`, { cookie });

    const items = ((await res.json()) as { items: { options: unknown[] }[] }).items;
    expect(items.map((i) => i.options)).toEqual([[], [], []]);
  });
});
