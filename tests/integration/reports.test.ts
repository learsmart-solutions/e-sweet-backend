import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src';
import { customerEmailOf } from '../../src/modules/identity';
import {
  MAX_ALERT_ATTEMPTS,
  MAX_SEND_ATTEMPTS,
  sendDueNotifications,
  type OutgoingEmail,
} from '../../src/modules/notifications';
import { transition, type OrderStatus } from '../../src/modules/orders';
import { succeededPaymentOf } from '../../src/modules/payments';
import { queueMissedOwnerReport, queueOwnerDailyReport } from '../../src/modules/reporting';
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
  OPEN_ALL_WEEK,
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
  counterCookie = await signedIn(staff, await makeStaff(conn.db, staff, 'attendant'));

  const email = new FakeEmail();
  shop = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
  const who = await verifiedCustomer(shop, email);
  await shop.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' });
  customerCookie = who.cookie;
});

beforeEach(async () => {
  await conn.client.query('truncate orders, order_day_numbers, notification_outbox cascade');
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

/** A walk-in order, paid at the counter, at the given time. Returns its id. */
const paidCounterOrder = async (
  paidAt: string,
  amountReceivedKobo = PICKUP_TOTAL,
  channel = 'bank_transfer',
) => {
  const res = await staff.call('POST', '/counter/orders', {
    cookie: counterCookie,
    body: { items: [{ menuItemId: ID.jollof, quantity: 1 }] },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const confirmed = await staff.call('POST', `/counter/orders/${code}/confirm-payment`, {
    cookie: counterCookie,
    body: { channel, amountReceivedKobo },
  });
  expect(confirmed.status).toBe(200);
  const { id } = (
    await conn.client.query<{ id: string }>(
      'update orders set received_at = $2 where code = $1 returning id',
      [code, paidAt],
    )
  ).rows[0]!;
  // Payment and move happen in one transaction, so they share a time.
  await conn.client.query('update payments set paid_at = $2 where order_id = $1', [id, paidAt]);
  return id;
};

const move = (id: string, to: OrderStatus, reason?: string) =>
  withTx(conn.db, (tx) => transition(tx, id, to, { kind: 'system' }, { reason }));

const report = (date: string, cookie = adminCookie) =>
  staff.call('GET', `/admin/reports/daily?date=${date}`, { cookie });

type Line = { count: number; revenueKobo: number };
type Report = {
  orders: number;
  revenueKobo: number;
  subtotalKobo: number;
  packFeeKobo: number;
  deliveryFeeKobo: number;
  discountKobo: number;
  refunds: { count: number; totalKobo: number };
  byFulfilment: (Line & { fulfilmentType: string })[];
  bySource: (Line & { source: string })[];
  byPaymentChannel: (Line & { provider: string; channel: string; receivedKobo: number })[];
  unsentAlerts: number;
};
const dayReport = async (date: string) => (await (await report(date)).json()) as Report;

/** Puts outbox rows straight in: [kind, status, days old]. Alerts have no user, emails a made-up one. */
const putOutboxRows = async (rows: [kind: string, status: string, daysOld: number][]) => {
  for (const [kind, status, daysOld] of rows) {
    await conn.client.query(
      `insert into notification_outbox (kind, dedupe_key, user_id, payload, status, created_at)
       values ($1, $2, case when $1 = 'payment_needs_attention' then null else gen_random_uuid() end,
               '{}'::jsonb, $3, now() - make_interval(days => $4))`,
      [kind, `test:${randomUUID()}`, status, daysOld],
    );
  }
};

describe('GET /api/admin/reports/daily', () => {
  it('counts support alerts that failed or are still waiting, so none is lost quietly', async () => {
    await conn.client.query('truncate notification_outbox');
    await putOutboxRows([
      ['payment_needs_attention', 'failed', 2],
      ['payment_needs_attention', 'pending', 0],
      ['payment_needs_attention', 'sending', 0],
      ['payment_needs_attention', 'sent', 0],
      ['payment_needs_attention', 'skipped', 0],
      ['order_confirmed', 'failed', 0],
    ]);
    expect((await dayReport('2026-12-07')).unsentAlerts).toBe(3);
    await conn.client.query('truncate notification_outbox');
    expect((await dayReport('2026-12-07')).unsentAlerts).toBe(0);
  });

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
        {
          provider: 'paystack',
          channel: 'card',
          count: 1,
          revenueKobo: DELIVERY_TOTAL,
          receivedKobo: DELIVERY_TOTAL,
        },
        {
          provider: 'paystack',
          channel: 'bank_transfer',
          count: 1,
          revenueKobo: PICKUP_TOTAL,
          receivedKobo: PICKUP_TOTAL,
        },
        {
          provider: 'manual',
          channel: 'bank_transfer',
          count: 1,
          revenueKobo: PICKUP_TOTAL,
          receivedKobo: PICKUP_TOTAL,
        },
      ]),
    );
  });

  it('returns every breakdown largest revenue first, ties by name, the same on every load', async () => {
    await paidWebOrder(pickupBody, '2026-12-07T10:00:00Z', 'card');
    await paidWebOrder(deliveryBody, '2026-12-07T11:00:00Z', 'card');
    await paidCounterOrder('2026-12-07T12:00:00Z', PICKUP_TOTAL, 'cash');
    await paidCounterOrder('2026-12-07T13:00:00Z', PICKUP_TOTAL, 'card');

    const day = await dayReport('2026-12-07');
    expect(day.byFulfilment.map((l) => l.fulfilmentType)).toEqual(['pickup', 'delivery']);
    expect(day.bySource.map((l) => l.source)).toEqual(['web', 'walk_in_counter']);
    expect(day.byPaymentChannel.map((l) => `${l.provider}:${l.channel}`)).toEqual([
      'paystack:card',
      'manual:card',
      'manual:cash',
    ]);
    expect(await dayReport('2026-12-07')).toEqual(day);
  });

  it('splits revenue into food, packs, delivery and discount, adding up to revenue', async () => {
    await paidWebOrder(deliveryBody, '2026-12-07T10:00:00Z');
    await paidWebOrder(pickupBody, '2026-12-07T11:00:00Z');
    const rejected = await paidWebOrder(deliveryBody, '2026-12-07T12:00:00Z');
    await move(rejected, 'rejected', 'Out of rice');

    const kept = await conn.client.query<Record<string, string>>(
      `select sum(subtotal_kobo) as sub, sum(pack_fee_kobo) as pack,
              sum(delivery_fee_kobo) as delivery, sum(discount_kobo) as discount
       from orders where status not in ('rejected', 'cancelled')`,
    );
    const day = await dayReport('2026-12-07');
    expect(day).toMatchObject({
      subtotalKobo: Number(kept.rows[0]!.sub),
      packFeeKobo: Number(kept.rows[0]!.pack),
      deliveryFeeKobo: Number(kept.rows[0]!.delivery),
      discountKobo: Number(kept.rows[0]!.discount),
    });
    expect(day.deliveryFeeKobo).toBeGreaterThan(0);
    expect(day.subtotalKobo + day.packFeeKobo + day.deliveryFeeKobo - day.discountKobo).toBe(
      day.revenueKobo,
    );
  });

  it('matches /counter/totals: counter money received, overpaid and refunded orders included', async () => {
    await paidCounterOrder('2026-12-07T10:00:00Z');
    // Transferred ₦100 more than the total.
    await paidCounterOrder('2026-12-07T11:00:00Z', PICKUP_TOTAL + 10000);
    const cancelled = await paidCounterOrder('2026-12-07T12:00:00Z');
    await move(cancelled, 'cancelled', 'Customer left');

    const counter = (await (
      await staff.call('GET', '/counter/totals?date=2026-12-07', { cookie: adminCookie })
    ).json()) as { totalKobo: number };
    const day = await dayReport('2026-12-07');
    const manual = day.byPaymentChannel.filter((l) => l.provider === 'manual');
    expect(manual.reduce((n, l) => n + l.receivedKobo, 0)).toBe(counter.totalKobo);
    expect(counter.totalKobo).toBe(3 * PICKUP_TOTAL + 10000);
    // Revenue is kept sales: the order totals, without the refunded one or the overpayment.
    expect(manual).toEqual([
      {
        provider: 'manual',
        channel: 'bank_transfer',
        count: 2,
        revenueKobo: 2 * PICKUP_TOTAL,
        receivedKobo: 3 * PICKUP_TOTAL + 10000,
      },
    ]);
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

  it('shows paid orders later rejected or cancelled as refunds, counted in no other line', async () => {
    await paidWebOrder(deliveryBody, '2026-12-07T10:00:00Z');
    const rejected = await paidWebOrder(pickupBody, '2026-12-07T11:00:00Z');
    await move(rejected, 'rejected', 'Out of rice');
    const cancelled = await paidWebOrder(pickupBody, '2026-12-07T12:00:00Z');
    await move(cancelled, 'cancelled', 'Customer asked');

    const day = await dayReport('2026-12-07');
    expect(day).toMatchObject({
      orders: 1,
      revenueKobo: DELIVERY_TOTAL,
      refunds: { count: 2, totalKobo: 2 * PICKUP_TOTAL },
    });
    expect(day.byFulfilment).toEqual([
      { fulfilmentType: 'delivery', count: 1, revenueKobo: DELIVERY_TOTAL },
      { fulfilmentType: 'pickup', count: 0, revenueKobo: 0 },
    ]);
    expect(day.bySource).toEqual([{ source: 'web', count: 1, revenueKobo: DELIVERY_TOTAL }]);
  });

  it('counts an order with two succeeded payments once', async () => {
    const id = await paidWebOrder(pickupBody, '2026-12-07T10:00:00Z');
    await conn.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, channel, paid_at)
       values ($1, 'paystack', $2, 'succeeded', $3, 'card', '2026-12-07T10:05:00Z')`,
      [id, `ESP-${randomUUID()}`, PICKUP_TOTAL],
    );
    const day = await dayReport('2026-12-07');
    expect(day).toMatchObject({ orders: 1, revenueKobo: PICKUP_TOTAL });
    expect(day.byPaymentChannel).toHaveLength(1);
  });

  it('answers an empty day with zeros', async () => {
    expect(await (await report('2026-12-01')).json()).toEqual({
      date: '2026-12-01',
      orders: 0,
      revenueKobo: 0,
      subtotalKobo: 0,
      packFeeKobo: 0,
      deliveryFeeKobo: 0,
      discountKobo: 0,
      refunds: { count: 0, totalKobo: 0 },
      byFulfilment: [],
      bySource: [],
      byPaymentChannel: [],
      unsentAlerts: 0,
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

describe("the owner's daily email (daily job)", () => {
  /** 03:30 in Lagos on 8 Dec, when the daily job runs: the report is for Monday 7 Dec. */
  const DAILY_RUN = fixedClock(new Date('2026-12-08T02:30:00Z'));
  const OWNERS = ['owner@esweet.test', 'partner@esweet.test'];

  const sendAll = async (failing = false) => {
    const sent: OutgoingEmail[] = [];
    await sendDueNotifications(
      conn.db,
      {
        sendEmail: async (email) => {
          if (failing) throw new Error('Resend is down');
          sent.push(email);
        },
      },
      {
        customerEmail: customerEmailOf,
        alertEmail: 'support@esweet.test',
        ownerReportEmails: OWNERS,
        paymentOf: succeededPaymentOf,
        subjectTag: '[staging] ',
      },
    );
    return sent.filter((email) => email.subject.includes('daily report'));
  };

  it("queues yesterday's report once however often the job runs, and sends it to every owner address", async () => {
    await paidCounterOrder('2026-12-07T13:00:00Z');
    await paidWebOrder(deliveryBody, '2026-12-07T15:00:00Z');
    await paidCounterOrder('2026-12-08T09:00:00Z'); // the next day: not in this report

    expect(await queueOwnerDailyReport(conn.db, DAILY_RUN)).toBe(1);
    expect(await queueOwnerDailyReport(conn.db, DAILY_RUN)).toBe(0);
    const rows = await conn.client.query<{ dedupe_key: string; user_id: string | null }>(
      `select dedupe_key, user_id from notification_outbox where kind = 'owner_daily_report'`,
    );
    expect(rows.rows).toEqual([{ dedupe_key: 'daily_report:2026-12-07', user_id: null }]);

    const sent = await sendAll();
    expect(sent).toHaveLength(1);
    const email = sent[0]!;
    expect(email.to).toEqual(OWNERS);
    expect(email.subject).toBe("[staging] e'sweet daily report: Mon 7 Dec 2026");
    expect(email.text).toContain('Orders: 2');
    expect(email.text).toContain(
      `Sales: ₦${((PICKUP_TOTAL + DELIVERY_TOTAL) / 100).toLocaleString('en-US')}`,
    );
    // Totals only: no customer, phone, address or order code.
    for (const personal of ['Ada', 'Obi', '8031234567', 'ES-', deliveryBody.address.street]) {
      expect(email.text).not.toContain(personal);
    }

    expect(await queueOwnerDailyReport(conn.db, DAILY_RUN)).toBe(0);
    expect(await sendAll()).toEqual([]);
  });

  const reportRows = async () =>
    (
      await conn.client.query<{ dedupe_key: string; status: string; attempts: number }>(
        `select dedupe_key, status, attempts from notification_outbox
          where kind = 'owner_daily_report' order by dedupe_key`,
      )
    ).rows;
  const makeDue = () =>
    conn.client.query(
      `update notification_outbox set next_attempt_at = now() - interval '1 second'`,
    );

  it('keeps retrying the report through a long Resend outage, like a payment alert, then logs an error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await queueOwnerDailyReport(conn.db, DAILY_RUN);
      for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
        await makeDue();
        await sendAll(true);
      }
      // Past a customer email's limit: still waiting to be sent.
      expect(await reportRows()).toMatchObject([{ status: 'pending' }]);
      expect(errors).not.toHaveBeenCalled();

      for (let attempt = MAX_SEND_ATTEMPTS + 1; attempt <= MAX_ALERT_ATTEMPTS; attempt++) {
        await makeDue();
        await sendAll(true);
      }
      expect(await reportRows()).toMatchObject([
        { status: 'failed', attempts: MAX_ALERT_ATTEMPTS },
      ]);
      const logged = errors.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(logged).toEqual([expect.objectContaining({ event: 'notification_failed' })]);
    } finally {
      errors.mockRestore();
    }
  });

  describe('when the 02:30 UTC run was missed (the 5-minute job catches up)', () => {
    const at = (iso: string) => fixedClock(new Date(iso));

    it('queues nothing before 03:30 in Lagos: the daily run has not been due yet', async () => {
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-08T02:29:00Z'))).toBe(0);
      expect(await reportRows()).toEqual([]);
    });

    it("queues yesterday's report once it is past 03:30 in Lagos and none was queued", async () => {
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-08T02:35:00Z'))).toBe(1);
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-08T02:40:00Z'))).toBe(0);
      expect(await reportRows()).toMatchObject([{ dedupe_key: 'daily_report:2026-12-07' }]);
      expect(await sendAll()).toHaveLength(1);
    });

    it('does nothing once the daily run has queued it, even after it was sent', async () => {
      await queueOwnerDailyReport(conn.db, DAILY_RUN);
      expect(await sendAll()).toHaveLength(1);

      expect(await queueMissedOwnerReport(conn.db, at('2026-12-08T22:55:00Z'))).toBe(0);
      expect(await sendAll()).toEqual([]);
    });

    it('catches up late in the day, and the next morning moves on to the next report', async () => {
      // 23:55 Lagos on 8 Dec: still the report for 7 Dec.
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-08T22:55:00Z'))).toBe(1);
      // 01:00 Lagos on 9 Dec: before 03:30, so not the report for 8 Dec yet.
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-09T00:00:00Z'))).toBe(0);
      expect(await queueMissedOwnerReport(conn.db, at('2026-12-09T02:35:00Z'))).toBe(1);
      expect((await reportRows()).map((r) => r.dedupe_key)).toEqual([
        'daily_report:2026-12-07',
        'daily_report:2026-12-08',
      ]);
    });
  });

  it('still sends on a day with no orders', async () => {
    expect(await queueOwnerDailyReport(conn.db, DAILY_RUN)).toBe(1);
    const [email] = await sendAll();
    expect(email?.text).toBe('No orders yesterday.');
  });

  it('says "Closed" when the store had no opening hours that day', async () => {
    await setStore(conn.client, { hours: { ...OPEN_ALL_WEEK, mon: null } });
    try {
      expect(await queueOwnerDailyReport(conn.db, DAILY_RUN)).toBe(1);
      const [email] = await sendAll();
      expect(email?.text).toBe('Closed yesterday.');
    } finally {
      await setStore(conn.client);
    }
  });
});
