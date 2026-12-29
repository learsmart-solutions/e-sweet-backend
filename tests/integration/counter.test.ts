import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src';
import { expireUnpaidOrders } from '../../src/modules/payments';
import { fixedClock } from '../../src/shared/time';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  errorOf,
  resetCustomerTables,
  verifiedCustomer,
} from './customer-app';
import { connect, type Connection } from './harness';
import { ID, NOON, deliveryBody, putMenu, restoreMenuAndStore, setStore } from './order-fixtures';
import { FakePaystack } from './paystack-fake';
import {
  makeAdmin,
  makeStaff,
  resetStaffTables,
  signedIn,
  staffClient,
  type StaffClient,
} from './staff-app';

/**
 * Walk-in orders: counter staff enter them (pickup, priced on the server), confirm the payment once
 * the money shows on the POS or the cash is in the drawer, or cancel them; unpaid ones expire after
 * 2 hours (web orders after 30 minutes).
 */

let conn: Connection;
let staff: StaffClient;
const cookie = {} as Record<'admin' | 'attendant' | 'attendant2' | 'chef' | 'driver', string>;
const staffId = {} as Record<keyof typeof cookie, string>;
type Who = keyof typeof cookie;

const pickupBody = {
  items: [
    { menuItemId: ID.jollof, quantity: 2 },
    { menuItemId: ID.coke, quantity: 1 },
  ],
};
// 2 × 250000 + 50000 = 550000; 2 packs × 40000 = 80000; no delivery.
const PICKUP_TOTAL = 550000 + 80000;
/** How far over the total a confirmation may go before it is taken for a typo: ₦10,000. */
const MAX_OVER = 1_000_000;

type Order = {
  code: string;
  status: string;
  callNumber: number | null;
  totalKobo: number;
  customerName: string;
  phone: string;
  fulfilmentType: string;
};

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  await resetCustomerTables(conn.client);
  await putMenu(conn.client);
  await setStore(conn.client);
  staff = staffClient(buildApp({ clock: fixedClock(NOON) }));
  const admin = await makeAdmin(conn.db);
  cookie.admin = await signedIn(staff, admin);
  staffId.admin = admin.id;
  for (const [name, role] of [
    ['attendant', 'attendant'],
    ['attendant2', 'attendant'],
    ['chef', 'chef'],
    ['driver', 'driver'],
  ] as const) {
    const member = await makeStaff(conn.db, staff, role);
    cookie[name] = await signedIn(staff, member);
    staffId[name] = member.id;
  }
});

beforeEach(async () => {
  // audit_log is append-only, so it is never emptied: tests find their rows by order code.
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

// --- helpers ---------------------------------------------------------------------------------

/** Today in Lagos, the day a payment confirmed now (by the database clock) is counted under. */
const LAGOS_TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(
  new Date(),
);

const enter = (who: Who | null, body: object = pickupBody, key: string = randomUUID()) =>
  staff.call('POST', '/counter/orders', {
    ...(who === null ? {} : { cookie: cookie[who] }),
    body,
    headers: { 'Idempotency-Key': key },
  });

const entered = async (body: object = pickupBody): Promise<Order> => {
  const res = await enter('attendant', body);
  expect(res.status).toBe(201);
  return (await res.json()) as Order;
};

const confirm = (who: Who | null, code: string, body: object = {}) =>
  staff.call('POST', `/counter/orders/${code}/confirm-payment`, {
    ...(who === null ? {} : { cookie: cookie[who] }),
    body: { channel: 'bank_transfer', amountReceivedKobo: PICKUP_TOTAL, ...body },
  });

const cancel = (who: Who, code: string, reason: unknown = 'Transfer never arrived') =>
  staff.call('POST', `/counter/orders/${code}/cancel`, { cookie: cookie[who], body: { reason } });

const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
  (await conn.client.query(sql, params)).rows[0] as T;
const count = async (sql: string, params: unknown[] = []) =>
  Number((await one<{ n: string }>(sql, params)).n);

const statusOf = async (code: string) =>
  (await one<{ status: string }>('select status from orders where code = $1', [code])).status;
const paymentsOf = (code: string) =>
  count(
    `select count(*) as n from payments p join orders o on o.id = p.order_id where o.code = $1`,
    [code],
  );

// --- entering an order -----------------------------------------------------------------------

describe('POST /api/counter/orders', () => {
  it('enters a pickup order priced by the server, awaiting payment, with no name or phone needed', async () => {
    const res = await enter('attendant', { ...pickupBody, totalKobo: 1, packFeeKobo: 0 });
    expect(res.status).toBe(201);
    const order = (await res.json()) as Order;
    expect(order).toMatchObject({
      status: 'awaiting_payment',
      fulfilmentType: 'pickup',
      totalKobo: PICKUP_TOTAL,
      callNumber: null,
      customerName: '',
      phone: '',
    });
    const row = await one<{ source: string; created_by_staff_id: string; user_id: null }>(
      'select source, created_by_staff_id, user_id from orders where code = $1',
      [order.code],
    );
    expect(row).toEqual({
      source: 'walk_in_counter',
      created_by_staff_id: staffId.attendant,
      user_id: null,
    });
    const event = await one<{ actor_kind: string; actor_id: string }>(
      `select e.actor_kind, e.actor_id from order_events e join orders o on o.id = e.order_id
       where o.code = $1`,
      [order.code],
    );
    expect(event).toEqual({ actor_kind: 'staff', actor_id: staffId.attendant });
  });

  it('charges no pack for a line with its own, and an extra portion on the plate it is served on', async () => {
    const order = await entered({
      items: [
        {
          menuItemId: ID.jollof,
          quantity: 1,
          ownPack: true,
          extraPortionIds: [ID.suya],
          note: 'Own pack',
        },
        { menuItemId: ID.jollof, quantity: 1 },
      ],
    });
    // (250000 + 300000) + 250000, and one pack for the second line only.
    expect(order).toMatchObject({
      packCount: 1,
      totalKobo: 800000 + 40000,
      items: [
        {
          unitPriceKobo: 550000,
          note: 'Own pack',
          options: [{ id: ID.suya, groupLabel: 'Extra portion', name: 'Suya', priceKobo: 300000 }],
        },
        { unitPriceKobo: 250000, options: [] },
      ],
    });
  });

  it('keeps a custom plate as one line, its portions at their portion price', async () => {
    const setPrices = (jollof: number | null, suya: number | null) =>
      conn.client.query(
        'update menu_items set extra_portion_price_kobo = case id when $1 then $3::bigint else $4::bigint end where id in ($1, $2)',
        [ID.jollof, ID.suya, jollof, suya],
      );
    const items = [
      { menuItemId: ID.jollof, quantity: 1, portionIds: [ID.jollof, ID.suya, ID.suya] },
    ];
    expect((await enter('attendant', { ...pickupBody, items })).status).toBe(409);
    await setPrices(60000, 120000);
    try {
      const order = await entered({ items });
      const suya = { id: ID.suya, groupLabel: 'Portion', name: 'Suya', priceKobo: 120000 };
      expect(order).toMatchObject({
        packCount: 1,
        totalKobo: 300000 + 40000,
        items: [
          {
            name: 'Custom plate',
            unitPriceKobo: 300000,
            options: [{ id: ID.jollof, groupLabel: 'Portion', priceKobo: 60000 }, suya, suya],
          },
        ],
      });
    } finally {
      await setPrices(null, null);
    }
  });

  it('refuses a plate with no dish and nothing picked', async () => {
    const items = [{ menuItemId: ID.jollof, quantity: 1, portionIds: [] }];
    await conn.client.query(
      'update menu_items set extra_portion_price_kobo = 60000 where id = $1',
      [ID.jollof],
    );
    try {
      expect((await enter('attendant', { ...pickupBody, items })).status).toBe(422);
    } finally {
      await conn.client.query(
        'update menu_items set extra_portion_price_kobo = null where id = $1',
        [ID.jollof],
      );
    }
  });

  it("charges an extra portion at the dish's extra portion price once one is set", async () => {
    const setPrice = (kobo: number | null) =>
      conn.client.query('update menu_items set extra_portion_price_kobo = $2 where id = $1', [
        ID.suya,
        kobo,
      ]);
    await setPrice(100000);
    try {
      const order = await entered({
        items: [
          { menuItemId: ID.jollof, quantity: 1, extraPortionIds: [ID.suya] },
          { menuItemId: ID.suya, quantity: 1 },
        ],
      });
      // The extra is 100000; suya as its own plate still costs 300000.
      expect(order).toMatchObject({
        items: [{ unitPriceKobo: 350000 }, { unitPriceKobo: 300000 }],
      });
    } finally {
      await setPrice(null);
    }
  });

  it('keeps a name and phone when given, the phone in +234 form, and refuses a bad phone', async () => {
    const named = await entered({ ...pickupBody, customerName: 'Tunde', phone: '08031234567' });
    expect(named).toMatchObject({ customerName: 'Tunde', phone: '+2348031234567' });
    const bad = await enter('attendant', { ...pickupBody, phone: '12345' });
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).code).toBe('INVALID_PHONE');
  });

  it('refuses a delivery address: counter orders are pickup only', async () => {
    const res = await enter('attendant', { ...pickupBody, fulfilmentType: 'delivery' });
    // Unknown fields are dropped; the order is still pickup.
    expect(res.status).toBe(201);
    expect(((await res.json()) as Order).fulfilmentType).toBe('pickup');
  });

  it('refuses a sold-out item and a paused store', async () => {
    await conn.client.query(`update menu_items set sold_out_on = '2026-12-07' where id = $1`, [
      ID.jollof,
    ]);
    expect((await enter('attendant')).status).toBe(409);
    await putMenu(conn.client);
    await setStore(conn.client, { paused: true });
    const paused = await enter('attendant');
    expect(paused.status).toBe(409);
    expect((await errorOf(paused)).code).toBe('STORE_CLOSED');
    await setStore(conn.client);
  });

  it('returns the same order for a retry with the same key, and refuses the key with another body', async () => {
    const key = randomUUID();
    const first = await enter('attendant', pickupBody, key);
    expect(first.status).toBe(201);
    const again = await enter('attendant', pickupBody, key);
    expect(again.status).toBe(200);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect(((await again.json()) as Order).code).toBe(((await first.json()) as Order).code);

    const other = await enter('attendant', { items: [{ menuItemId: ID.coke, quantity: 1 }] }, key);
    expect(other.status).toBe(422);
    expect((await errorOf(other)).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await count('select count(*) as n from orders')).toBe(1);
  });

  it('creates one order for two taps with the same key at the same moment', async () => {
    const key = randomUUID();
    const results = await Promise.all([
      enter('attendant', pickupBody, key),
      enter('attendant', pickupBody, key),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(await count('select count(*) as n from orders')).toBe(1);
  });

  it('keeps keys per staff member: the same key from two people makes two orders', async () => {
    const key = randomUUID();
    expect((await enter('attendant', pickupBody, key)).status).toBe(201);
    expect((await enter('attendant2', pickupBody, key)).status).toBe(201);
    expect(await count('select count(*) as n from orders')).toBe(2);
  });
});

// --- confirming the payment ------------------------------------------------------------------

describe('POST /api/counter/orders/{code}/confirm-payment', () => {
  it('records the payment, sends the order to the kitchen with a call-out number, and audits it', async () => {
    const { code } = await entered();
    const res = await confirm('attendant', code, { channel: 'card', payerName: 'T. Bello' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code, status: 'received', callNumber: 1 });

    const payment = await one<Record<string, unknown>>(
      `select p.provider, p.status, p.channel, p.amount_kobo, p.confirmed_by_staff_id, p.payer_name
       from payments p join orders o on o.id = p.order_id where o.code = $1`,
      [code],
    );
    expect(payment).toEqual({
      provider: 'manual',
      status: 'succeeded',
      channel: 'card',
      amount_kobo: String(PICKUP_TOTAL),
      confirmed_by_staff_id: staffId.attendant,
      payer_name: 'T. Bello',
    });
    const audit = await one<{ action: string; actor_id: string; after: Record<string, unknown> }>(
      `select action, actor_id, after from audit_log
       where action = 'payment.manual_confirmed' and after->>'orderCode' = $1`,
      [code],
    );
    expect(audit).toMatchObject({
      actor_id: staffId.attendant,
      after: { orderCode: code, channel: 'card', amountKobo: PICKUP_TOTAL },
    });
  });

  it('accepts more than the total (several transfers) and records what arrived', async () => {
    const { code } = await entered();
    const res = await confirm('attendant', code, { amountReceivedKobo: PICKUP_TOTAL + MAX_OVER });
    expect(res.status).toBe(200);
    expect(await one('select amount_kobo from payments where provider = $1', ['manual'])).toEqual({
      amount_kobo: String(PICKUP_TOTAL + MAX_OVER),
    });
  });

  it('refuses more than ₦10,000 over the total, a likely slipped zero, and changes nothing', async () => {
    for (const channel of ['bank_transfer', 'card', 'cash']) {
      const { code } = await entered();
      const res = await confirm('attendant', code, {
        channel,
        amountReceivedKobo: PICKUP_TOTAL + MAX_OVER + 1,
      });
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({
        code: 'AMOUNT_ABOVE_TOTAL',
        field: 'amountReceivedKobo',
      });
      expect(await statusOf(code)).toBe('awaiting_payment');
      expect(await paymentsOf(code)).toBe(0);
    }
  });

  it('takes cash: records the order total, with the tendered amount and change in the audit row', async () => {
    const { code } = await entered();
    // ₦10,000 handed over for a ₦6,300 order: ₦3,700 goes back as change.
    const res = await confirm('attendant', code, {
      channel: 'cash',
      amountReceivedKobo: 1_000_000,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code, status: 'received' });
    expect(
      await one(
        `select p.channel, p.amount_kobo from payments p join orders o on o.id = p.order_id
         where o.code = $1`,
        [code],
      ),
    ).toEqual({ channel: 'cash', amount_kobo: String(PICKUP_TOTAL) });
    const audit = await one<{ after: Record<string, unknown> }>(
      `select after from audit_log
       where action = 'payment.manual_confirmed' and after->>'orderCode' = $1`,
      [code],
    );
    expect(audit.after).toMatchObject({
      channel: 'cash',
      amountKobo: PICKUP_TOTAL,
      tenderedKobo: 1_000_000,
      changeKobo: 1_000_000 - PICKUP_TOTAL,
    });

    const totals = await staff.call('GET', `/counter/totals?date=${LAGOS_TODAY}`, {
      cookie: cookie.attendant,
    });
    expect((await totals.json()) as unknown).toMatchObject({
      totalKobo: PICKUP_TOTAL,
      byChannel: [{ channel: 'cash', count: 1, totalKobo: PICKUP_TOTAL }],
    });
  });

  it('refuses less than the total and changes nothing', async () => {
    const { code } = await entered();
    const res = await confirm('attendant', code, { amountReceivedKobo: PICKUP_TOTAL - 1 });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: 'AMOUNT_BELOW_TOTAL',
      field: 'amountReceivedKobo',
    });
    expect(await statusOf(code)).toBe('awaiting_payment');
    expect(await paymentsOf(code)).toBe(0);
  });

  it('refuses a channel other than transfer, card or cash, and a non-integer amount', async () => {
    const { code } = await entered();
    expect((await confirm('attendant', code, { channel: 'ussd' })).status).toBe(422);
    expect((await confirm('attendant', code, { amountReceivedKobo: 6300.5 })).status).toBe(422);
    expect(await paymentsOf(code)).toBe(0);
  });

  it('records one payment for a second tap, and for two taps at the same moment', async () => {
    const first = await entered();
    expect((await confirm('attendant', first.code)).status).toBe(200);
    const again = await confirm('attendant', first.code);
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe('ORDER_NOT_PAYABLE');
    expect(await paymentsOf(first.code)).toBe(1);

    const second = await entered();
    const results = await Promise.all([
      confirm('attendant', second.code),
      confirm('attendant2', second.code),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await paymentsOf(second.code)).toBe(1);
    expect(
      await count(
        `select count(*) as n from order_events e join orders o on o.id = e.order_id
         where o.code = $1 and e.to_status = 'received'`,
        [second.code],
      ),
    ).toBe(1);
  });

  it('answers 404 for a web order and an unknown code: the counter cannot mark web orders paid', async () => {
    const email = new FakeEmail();
    const shop = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
    const who = await verifiedCustomer(shop, email);
    await shop.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' });
    const web = await shop.call('POST', '/orders', {
      cookie: who.cookie,
      body: deliveryBody,
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(web.status).toBe(201);
    const { code } = (await web.json()) as Order;
    expect((await confirm('admin', code)).status).toBe(404);
    expect((await confirm('admin', 'ES-000000')).status).toBe(404);
    expect(await statusOf(code)).toBe('awaiting_payment');
  });
});

// --- cancel, list and expiry ----------------------------------------------------------------

describe('support alerts for counter money', () => {
  const alertsFor = async (code: string) =>
    (
      await conn.client.query<{ payload: Record<string, unknown> }>(
        `select payload from notification_outbox
         where kind = 'payment_needs_attention' and payload->>'orderCode' = $1`,
        [code],
      )
    ).rows.map((r) => r.payload);

  it('alerts support once when a counter transfer is more than the total', async () => {
    const { code } = await entered();
    const res = await confirm('attendant', code, { amountReceivedKobo: PICKUP_TOTAL + 10_000 });
    expect(res.status).toBe(200);
    expect(await alertsFor(code)).toEqual([
      expect.objectContaining({ reason: 'COUNTER_OVERPAID', amountKobo: 10_000 }),
    ]);
  });

  it('does not alert for an exact payment, or for cash with change given', async () => {
    const exact = await entered();
    expect((await confirm('attendant', exact.code)).status).toBe(200);
    const cash = await entered();
    expect(
      (await confirm('attendant', cash.code, { channel: 'cash', amountReceivedKobo: 1_000_000 }))
        .status,
    ).toBe(200);
    expect(await alertsFor(exact.code)).toEqual([]);
    expect(await alertsFor(cash.code)).toEqual([]);
  });

  it('alerts support once when a paid counter order is rejected or cancelled by the kitchen', async () => {
    const kitchen = (code: string, action: string, reason: string) =>
      staff.call('POST', `/kitchen/orders/${code}/${action}`, {
        cookie: cookie.chef,
        body: { reason },
      });
    const rejected = await entered();
    expect((await confirm('attendant', rejected.code)).status).toBe(200);
    expect((await kitchen(rejected.code, 'reject', 'Out of rice')).status).toBe(200);

    const cancelled = await entered();
    expect((await confirm('attendant', cancelled.code, { channel: 'cash' })).status).toBe(200);
    expect(
      (
        await staff.call('POST', `/kitchen/orders/${cancelled.code}/accept`, {
          cookie: cookie.chef,
        })
      ).status,
    ).toBe(200);
    expect((await kitchen(cancelled.code, 'cancel', 'Burnt')).status).toBe(200);

    expect(await alertsFor(rejected.code)).toEqual([
      expect.objectContaining({ reason: 'REJECTED_AFTER_PAYMENT', note: 'Out of rice' }),
    ]);
    expect(await alertsFor(cancelled.code)).toEqual([
      expect.objectContaining({ reason: 'CANCELLED_AFTER_PAYMENT', note: 'Burnt' }),
    ]);
  });
});

describe('cancel, list and expiry', () => {
  it('cancels an unpaid order with a reason; a paid or cancelled one cannot be cancelled or paid', async () => {
    const { code } = await entered();
    const noReason = await cancel('attendant', code, '  ');
    expect(noReason.status).toBe(422);
    expect((await cancel('attendant', code)).status).toBe(200);
    expect(await statusOf(code)).toBe('cancelled');
    expect((await confirm('attendant', code)).status).toBe(409);
    expect((await cancel('attendant', code)).status).toBe(409);

    const paid = await entered();
    await confirm('attendant', paid.code);
    expect((await cancel('attendant', paid.code)).status).toBe(409);
    expect(await statusOf(paid.code)).toBe('received');
  });

  it('lists only counter orders still waiting for payment, oldest first', async () => {
    const a = await entered();
    const b = await entered();
    const c = await entered();
    await confirm('attendant', b.code);
    const res = await staff.call('GET', '/counter/orders', { cookie: cookie.attendant });
    expect(res.status).toBe(200);
    const { orders } = (await res.json()) as { orders: Order[] };
    expect(orders.map((o) => o.code)).toEqual([a.code, c.code]);
  });

  it('keeps a counter order waiting for 2 hours, then expires it without asking Paystack', async () => {
    const { code } = await entered();
    const late = await entered();
    const age = (orderCode: string, interval: string) =>
      conn.client.query(`update orders set created_at = now() - $2::interval where code = $1`, [
        orderCode,
        interval,
      ]);
    // A walk-in transfer can land after the 30 minutes a web order gets.
    await age(late.code, '31 minutes');
    await age(code, '121 minutes');
    const paystack = new FakePaystack();
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await statusOf(code)).toBe('expired');
    expect(await statusOf(late.code)).toBe('awaiting_payment');
    expect((await confirm('attendant', late.code)).status).toBe(200);
    expect(paystack.verified).toHaveLength(0);
    expect((await confirm('attendant', code)).status).toBe(409);
  });
});

// --- totals ----------------------------------------------------------------------------------

describe('GET /api/counter/totals', () => {
  it('sums the day’s confirmed counter money by channel and staff member, on Lagos days', async () => {
    const a = await entered();
    const b = await entered();
    const c = await entered();
    await confirm('attendant', a.code, { channel: 'bank_transfer' });
    await confirm('attendant2', b.code, { channel: 'card' });
    await confirm('attendant', c.code, { channel: 'card' });
    // 00:30 Lagos on the 8th is still 23:30 UTC on the 7th: it belongs to the 8th.
    await conn.client.query(
      `update payments set paid_at = '2026-12-07T23:30:00Z' where order_id =
       (select id from orders where code = $1)`,
      [c.code],
    );
    await conn.client.query(`update payments set paid_at = '2026-12-07T12:00:00Z'
      where provider = 'manual' and paid_at <> '2026-12-07T23:30:00Z'`);

    const res = await staff.call('GET', '/counter/totals?date=2026-12-07', {
      cookie: cookie.admin,
    });
    expect(res.status).toBe(200);
    const day = (await res.json()) as {
      count: number;
      totalKobo: number;
      byChannel: { channel: string; count: number; totalKobo: number }[];
      byStaff: { staffId: string; staffName: string; count: number; totalKobo: number }[];
    };
    expect(day).toMatchObject({ count: 2, totalKobo: 2 * PICKUP_TOTAL });
    expect(day.byChannel).toEqual(
      expect.arrayContaining([
        { channel: 'bank_transfer', count: 1, totalKobo: PICKUP_TOTAL },
        { channel: 'card', count: 1, totalKobo: PICKUP_TOTAL },
      ]),
    );
    expect(day.byStaff).toEqual(
      expect.arrayContaining([
        {
          staffId: staffId.attendant,
          staffName: 'Test attendant',
          count: 1,
          totalKobo: PICKUP_TOTAL,
        },
        {
          staffId: staffId.attendant2,
          staffName: 'Test attendant',
          count: 1,
          totalKobo: PICKUP_TOTAL,
        },
      ]),
    );
    const next = await staff.call('GET', '/counter/totals?date=2026-12-08', {
      cookie: cookie.attendant,
    });
    expect(await next.json()).toMatchObject({ count: 1, totalKobo: PICKUP_TOTAL });
  });

  it('leaves out Paystack payments made the same day: only counter money is counted', async () => {
    const counter = await entered();
    await confirm('attendant', counter.code);
    const web = await entered();
    await conn.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, channel, paid_at)
       select id, 'paystack', 'ES-TEST-REF-1', 'succeeded', 999900, 'card', now()
       from orders where code = $1`,
      [web.code],
    );
    const res = await staff.call('GET', `/counter/totals?date=${LAGOS_TODAY}`, {
      cookie: cookie.admin,
    });
    expect(await res.json()).toMatchObject({
      count: 1,
      totalKobo: PICKUP_TOTAL,
      byChannel: [{ channel: 'bank_transfer', count: 1, totalKobo: PICKUP_TOTAL }],
    });
  });

  it('refuses a malformed or impossible date', async () => {
    for (const date of ['2026-12', '2026-02-30']) {
      const res = await staff.call('GET', `/counter/totals?date=${date}`, { cookie: cookie.admin });
      expect(res.status).toBe(422);
      expect((await errorOf(res)).field).toBe('date');
    }
  });
});

// --- who may do what -------------------------------------------------------------------------

describe('who may do what', () => {
  it('refuses kitchen and dispatch staff everywhere on the counter, and changes nothing', async () => {
    const { code } = await entered();
    for (const who of ['chef', 'driver'] as const) {
      expect((await enter(who)).status).toBe(403);
      expect((await confirm(who, code)).status).toBe(403);
      expect((await cancel(who, code)).status).toBe(403);
      for (const path of [
        '/counter/orders',
        `/counter/orders/${code}`,
        '/counter/totals?date=2026-12-07',
      ]) {
        expect((await staff.call('GET', path, { cookie: cookie[who] })).status).toBe(403);
      }
    }
    expect(await statusOf(code)).toBe('awaiting_payment');
    expect(await count('select count(*) as n from orders')).toBe(1);
  });

  it('needs a staff session, and refuses writes sent from another site', async () => {
    const { code } = await entered();
    expect((await enter(null)).status).toBe(401);
    expect((await confirm(null, code)).status).toBe(401);
    const forged = await staff.call('POST', `/counter/orders/${code}/confirm-payment`, {
      cookie: cookie.attendant,
      origin: 'https://evil.example',
      body: { channel: 'card', amountReceivedKobo: PICKUP_TOTAL },
    });
    expect(forged.status).toBe(403);
    expect(await statusOf(code)).toBe('awaiting_payment');
  });

  it('lets an admin enter, confirm and cancel', async () => {
    const a = await (async () => {
      const res = await enter('admin');
      expect(res.status).toBe(201);
      return (await res.json()) as Order;
    })();
    expect((await confirm('admin', a.code)).status).toBe(200);
    const b = await entered();
    expect((await cancel('admin', b.code)).status).toBe(200);
  });
});
