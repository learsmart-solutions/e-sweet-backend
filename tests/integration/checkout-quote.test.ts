import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../../src/shared/time';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  errorOf,
  type CustomerClient,
} from './customer-app';
import { connect, type Connection } from './harness';
import {
  DELIVERY_FEE,
  DELIVERY_TOTAL,
  ID,
  NOON,
  OPEN_ALL_WEEK,
  PACK_FEE,
  TODAY,
  deliveryBody,
  putMenu,
  restoreMenuAndStore,
  setStore,
} from './order-fixtures';

let conn: Connection;
let client: CustomerClient;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  await putMenu(conn.client);
  await setStore(conn.client);
  client = customerClient({
    email: new FakeEmail(),
    google: new FakeGoogle(),
    clock: fixedClock(NOON),
  });
});
afterAll(async () => {
  if (conn) await restoreMenuAndStore(conn.client);
  await conn?.end();
});

const quote = (body: unknown) => client.call('POST', '/checkout/quote', { body });

describe('POST /api/checkout/quote', () => {
  it('prices the bag from the menu and ignores prices and totals sent by the client', async () => {
    const res = await quote({
      fulfilmentType: 'delivery',
      items: [
        { menuItemId: ID.jollof, quantity: 2, unitPriceKobo: 1, priceKobo: 1 },
        { menuItemId: ID.coke, quantity: 1, unitPriceKobo: 1 },
      ],
      subtotalKobo: 1,
      packFeeKobo: 0,
      deliveryFeeKobo: 0,
      discountKobo: 999999,
      totalKobo: 100,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      subtotalKobo: 550000,
      packCount: 2,
      packUnitFeeKobo: PACK_FEE,
      packFeeKobo: 80000,
      deliveryFeeKobo: DELIVERY_FEE,
      discountKobo: 0,
      totalKobo: DELIVERY_TOTAL,
    });
  });

  it('needs no sign-in', async () => {
    const res = await quote({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 1 }],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deliveryFeeKobo: 0, totalKobo: 300000 + PACK_FEE });
  });

  it('refuses while ordering is paused', async () => {
    await setStore(conn.client, { paused: true });
    const res = await quote({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 1 }],
    });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('STORE_CLOSED');
  });

  it('refuses outside opening hours', async () => {
    await setStore(conn.client, {
      hours: { ...OPEN_ALL_WEEK, mon: { open: '17:00', close: '21:00' } },
    });
    const res = await quote({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 1 }],
    });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('STORE_CLOSED');
  });

  it('refuses an item sold out today and names its line', async () => {
    await conn.client.query('update menu_items set sold_out_on = $1 where id = $2', [
      TODAY,
      ID.coke,
    ]);
    const res = await quote(deliveryBody);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
      field: 'items.1.menuItemId',
    });
  });

  it('accepts an item sold out yesterday', async () => {
    await conn.client.query(`update menu_items set sold_out_on = '2026-12-06' where id = $1`, [
      ID.coke,
    ]);
    expect((await quote(deliveryBody)).status).toBe(200);
  });

  it('refuses archived items, items in archived categories and unknown items', async () => {
    for (const id of [ID.oldDish, ID.hiddenDish, ID.unknown]) {
      const res = await quote({
        fulfilmentType: 'pickup',
        items: [{ menuItemId: id, quantity: 1 }],
      });
      expect(res.status, id).toBe(409);
      expect(await errorOf(res)).toMatchObject({
        code: 'ITEM_UNAVAILABLE',
        field: 'items.0.menuItemId',
      });
    }
  });

  it('refuses an empty bag and bad quantities', async () => {
    const bad = [
      { fulfilmentType: 'pickup', items: [] },
      { fulfilmentType: 'pickup', items: [{ menuItemId: ID.suya, quantity: 0 }] },
      { fulfilmentType: 'pickup', items: [{ menuItemId: ID.suya, quantity: 51 }] },
      { fulfilmentType: 'pickup', items: [{ menuItemId: ID.suya, quantity: 1.5 }] },
      { fulfilmentType: 'drone', items: [{ menuItemId: ID.suya, quantity: 1 }] },
    ];
    for (const body of bad) {
      const res = await quote(body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect((await errorOf(res)).code).toBe('VALIDATION_ERROR');
    }
  });

  it('accepts the same item on two lines (plates with different picks), priced separately', async () => {
    const res = await quote({
      fulfilmentType: 'pickup',
      items: [
        { menuItemId: ID.suya, quantity: 1 },
        { menuItemId: ID.suya, quantity: 2 },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ subtotalKobo: 900000, packCount: 3 });
  });

  it('refuses a bag whose total would pass the largest amount, instead of failing', async () => {
    // ₦100,000,000 is the most any price may be; two of them pass the largest total we handle.
    await conn.client.query('update menu_items set price_kobo = 10000000000 where id = $1', [
      ID.suya,
    ]);
    const res = await quote({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 2 }],
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'items' });
  });
});
