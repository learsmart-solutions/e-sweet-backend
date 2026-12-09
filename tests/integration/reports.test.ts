import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src';
import { transition, type OrderStatus } from '../../src/modules/orders';
import { fixedClock } from '../../src/shared/time';
import { withTx } from '../../src/shared/tx';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  resetCustomerTables,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';
import { connect, type Connection } from './harness';
import {
  DELIVERY_TOTAL,
  ID,
  NOON,
  deliveryBody,
  putMenu,
  restoreMenuAndStore,
  setStore,
} from './order-fixtures';
import {
  makeAdmin,
  makeStaff,
  resetStaffTables,
  signedIn,
  staffClient,
  type StaffClient,
} from './staff-app';

/**
 * The owner's daily report: orders count on the Lagos day they were paid; revenue leaves out
 * paid orders later rejected or cancelled, which show as refunds.
 */

let conn: Connection;
let staff: StaffClient;
let shop: CustomerClient;
let customerCookie: string;
let adminCookie: string;
let counterCookie: string;

const pickupBody = { fulfilmentType: 'pickup', items: [{ menuItemId: ID.jollof, quantity: 1 }] };
// 250000 + 1 pack × 40000.
const PICKUP_TOTAL = 250000 + 40000;

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  await resetCustomerTables(conn.client);
  await putMenu(conn.client);
  await setStore(conn.client);
  staff = staffClient(buildApp({ clock: fixedClock(NOON) }));
  const admin = await makeAdmin(conn.db);
  adminCookie = await signedIn(staff, admin);
  counterCookie = await signedIn(staff, await makeStaff(conn.db, staff, 'counter'));

  const email = new FakeEmail();
  shop = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
  const who = await verifiedCustomer(shop, email);
  await shop.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' });
  customerCookie = who.cookie;
});

beforeEach(async () => {
  await conn.client.query('truncate orders, order_day_numbers cascade');
});

afterAll(async () => {
  if (conn) {
    await resetCustomerTables(conn.client);
    await resetStaffTables(conn.client);
    await restoreMenuAndStore(conn.client);
  }
  await conn?.end();
});

/** A web order, paid by Paystack (as recorded by the webhook), at the given time. */
const paidWebOrder = async (body: object, paidAt: string, channel = 'card') => {
  const res = await shop.call('POST', '/orders', {
    cookie: customerCookie,
    body,
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const { id, total_kobo } = (
    await conn.client.query<{ id: string; total_kobo: string }>(
      'select id, total_kobo from orders where code = $1',
      [code],
    )
  ).rows[0]!;
  await conn.client.query(
    `insert into payments (order_id, provider, reference, status, amount_kobo, channel, paid_at)
     values ($1, 'paystack', $2, 'succeeded', $3, $4, $5)`,
    [id, `ESP-${randomUUID()}`, total_kobo, channel, paidAt],
  );
  await withTx(conn.db, (tx) => transition(tx, id, 'received', { kind: 'system' }));
  await conn.client.query('update orders set received_at = $2 where id = $1', [id, paidAt]);
  return id;
};

/** A walk-in order, paid at the counter, at the given time. */
const paidCounterOrder = async (paidAt: string) => {
  const res = await staff.call('POST', '/counter/orders', {
    cookie: counterCookie,
    body: { items: [{ menuItemId: ID.jollof, quantity: 1 }] },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const confirmed = await staff.call('POST', `/counter/orders/${code}/confirm-payment`, {
    cookie: counterCookie,
    body: { channel: 'bank_transfer', amountReceivedKobo: PICKUP_TOTAL },
  });
  expect(confirmed.status).toBe(200);
  await conn.client.query('update orders set received_at = $2 where code = $1', [code, paidAt]);
};

const move = (id: string, to: OrderStatus, reason?: string) =>
  withTx(conn.db, (tx) => transition(tx, id, to, { kind: 'system' }, { reason }));

const report = (date: string, cookie = adminCookie) =>
  staff.call('GET', `/admin/reports/daily?date=${date}`, { cookie });

describe('GET /api/admin/reports/daily', () => {
  it('totals the day’s paid orders by fulfilment, source and payment channel', async () => {
    await paidWebOrder(deliveryBody, '2026-12-07T10:00:00Z', 'card');
    await paidWebOrder(pickupBody, '2026-12-07T12:00:00Z', 'bank_transfer');
    await paidCounterOrder('2026-12-07T13:00:00Z');
    // Not paid: never counted.
    await shop.call('POST', '/orders', {
      cookie: customerCookie,
      body: pickupBody,
      headers: { 'Idempotency-Key': randomUUID() },
    });

    const res = await report('2026-12-07');
    expect(res.status).toBe(200);
    const day = (await res.json()) as Record<string, unknown>;
    expect(day).toMatchObject({
      date: '2026-12-07',
      orders: 3,
      revenueKobo: DELIVERY_TOTAL + 2 * PICKUP_TOTAL,
      refunds: { count: 0, totalKobo: 0 },
    });
    expect(day.byFulfilment).toEqual(
      expect.arrayContaining([
        { fulfilmentType: 'delivery', count: 1, revenueKobo: DELIVERY_TOTAL },
        { fulfilmentType: 'pickup', count: 2, revenueKobo: 2 * PICKUP_TOTAL },
      ]),
    );
    expect(day.bySource).toEqual(
      expect.arrayContaining([
        { source: 'web', count: 2, revenueKobo: DELIVERY_TOTAL + PICKUP_TOTAL },
        { source: 'walk_in_counter', count: 1, revenueKobo: PICKUP_TOTAL },
      ]),
    );
    expect(day.byPaymentChannel).toEqual(
      expect.arrayContaining([
        { provider: 'paystack', channel: 'card', count: 1, revenueKobo: DELIVERY_TOTAL },
        { provider: 'paystack', channel: 'bank_transfer', count: 1, revenueKobo: PICKUP_TOTAL },
        { provider: 'manual', channel: 'bank_transfer', count: 1, revenueKobo: PICKUP_TOTAL },
      ]),
    );
  });

  it('counts orders on the Lagos day they were paid, not the UTC day', async () => {
    // 23:30 UTC on the 7th is 00:30 on the 8th in Lagos.
    await paidWebOrder(pickupBody, '2026-12-07T23:30:00Z');
    // 23:00 UTC on the 6th is exactly Lagos midnight: the 7th.
    await paidWebOrder(pickupBody, '2026-12-06T23:00:00Z');
    const seventh = (await (await report('2026-12-07')).json()) as { orders: number };
    const eighth = (await (await report('2026-12-08')).json()) as { orders: number };
    expect([seventh.orders, eighth.orders]).toEqual([1, 1]);
  });

  it('shows paid orders later rejected or cancelled as refunds, not revenue', async () => {
    await paidWebOrder(deliveryBody, '2026-12-07T10:00:00Z');
    const rejected = await paidWebOrder(pickupBody, '2026-12-07T11:00:00Z');
    await move(rejected, 'rejected', 'Out of rice');

    const day = (await (await report('2026-12-07')).json()) as Record<string, unknown>;
    expect(day).toMatchObject({
      orders: 2,
      revenueKobo: DELIVERY_TOTAL,
      refunds: { count: 1, totalKobo: PICKUP_TOTAL },
    });
  });

  it('answers an empty day with zeros', async () => {
    expect(await (await report('2026-12-01')).json()).toEqual({
      date: '2026-12-01',
      orders: 0,
      revenueKobo: 0,
      refunds: { count: 0, totalKobo: 0 },
      byFulfilment: [],
      bySource: [],
      byPaymentChannel: [],
    });
  });

  it('is for admins only, and refuses a malformed or impossible date', async () => {
    expect((await report('2026-12-07', counterCookie)).status).toBe(403);
    expect((await staff.call('GET', '/admin/reports/daily?date=2026-12-07')).status).toBe(401);
    for (const date of ['2026-12', '2026-02-30']) {
      expect((await report(date)).status).toBe(422);
    }
  });
});
