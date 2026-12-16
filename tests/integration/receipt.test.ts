import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src';
import { transition } from '../../src/modules/orders';
import { fixedClock } from '../../src/shared/time';
import { withTx } from '../../src/shared/tx';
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
  ADDRESS,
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
 * GET /api/kitchen/orders/{code}/receipt: any paid order (web or walk-in) as admin and the
 * attendant print or show it. Web orders are placed by a real customer and paid by writing the
 * Paystack payment row and moving the order to received (the Paystack flow itself is covered in
 * payments.test.ts); counter orders go through the real counter routes.
 */

let conn: Connection;
let email: FakeEmail;
let shop: CustomerClient;
let staff: StaffClient;
let customer: { cookie: string };
const cookie = {} as Record<'admin' | 'attendant' | 'cashier' | 'chef' | 'driver', string>;
const staffId = {} as Record<keyof typeof cookie, string>;
type Who = keyof typeof cookie;

const pickupItems = [
  { menuItemId: ID.jollof, quantity: 2 },
  { menuItemId: ID.coke, quantity: 1 },
];
// 2 × 250000 + 50000 = 550000; 2 packs × 40000 = 80000; no delivery.
const PICKUP_TOTAL = 550000 + 80000;
const PAID_AT = '2026-12-07T11:05:00.000Z';

const ORDER_FIELDS = [
  'code',
  'callNumber',
  'status',
  'fulfilmentType',
  'scheduledFor',
  'placedAt',
  'customerName',
  'phone',
  'address',
  'kitchenNote',
  'items',
  'subtotalKobo',
  'packCount',
  'packUnitFeeKobo',
  'packFeeKobo',
  'deliveryFeeKobo',
  'discountKobo',
  'totalKobo',
  'history',
  'message',
];

type Receipt = Record<string, unknown> & {
  code: string;
  status: string;
  source: string;
  paidAt: string | null;
  totalKobo: number;
  items: { name: string; unitPriceKobo: number; quantity: number; lineTotalKobo: number }[];
  payment: {
    provider: string;
    channel: string | null;
    reference: string | null;
    cardLast4: string | null;
    amountReceivedKobo: number | null;
    feesKobo: number | null;
  } | null;
  servedBy: { name: string } | null;
};

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  await resetCustomerTables(conn.client);
  await putMenu(conn.client);
  await setStore(conn.client);

  email = new FakeEmail();
  shop = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
  const who = await verifiedCustomer(shop, email);
  expect(
    (await shop.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' }))
      .status,
  ).toBe(200);
  customer = who;

  staff = staffClient(buildApp({ clock: fixedClock(NOON) }));
  const admin = await makeAdmin(conn.db);
  cookie.admin = await signedIn(staff, admin);
  staffId.admin = admin.id;
  for (const [name, role] of [
    ['attendant', 'attendant'],
    ['cashier', 'attendant'],
    ['chef', 'chef'],
    ['driver', 'driver'],
  ] as const) {
    const member = await makeStaff(conn.db, staff, role);
    cookie[name] = await signedIn(staff, member);
    staffId[name] = member.id;
  }
  // Distinct names, so a receipt shows which of them served.
  for (const [name, full] of [
    ['attendant', 'Tola Front'],
    ['cashier', 'Bisi Till'],
    ['chef', 'Kunle Pot'],
  ] as const) {
    await conn.client.query('update staff_users set name = $1 where id = $2', [
      full,
      staffId[name],
    ]);
  }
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

// --- helpers ---------------------------------------------------------------------------------

const idOf = async (code: string) =>
  (await conn.client.query<{ id: string }>('select id from orders where code = $1', [code]))
    .rows[0]!.id;

/** A customer's web order, awaiting payment. */
const placed = async (body: object = deliveryBody): Promise<string> => {
  const res = await shop.call('POST', '/orders', {
    cookie: customer.cookie,
    body,
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
};

/** Paystack's fee on the test payments, as its verify answer gives it. */
const PAYSTACK_FEES = 22_750;

/** Pays a web order through Paystack, as settling a verified charge does; returns the reference. */
const paidOnline = async (code: string, channel = 'card'): Promise<string> => {
  const id = await idOf(code);
  const reference = `ESP-${randomUUID()}`;
  const { rows } = await conn.client.query<{ total_kobo: string }>(
    'select total_kobo from orders where id = $1',
    [id],
  );
  await conn.client.query(
    `insert into payments (order_id, provider, reference, status, amount_kobo, fees_kobo, channel, paid_at)
     values ($1, 'paystack', $2, 'succeeded', $3, $4, $5, $6)`,
    [id, reference, rows[0]!.total_kobo, PAYSTACK_FEES, channel, PAID_AT],
  );
  await withTx(conn.db, (tx) => transition(tx, id, 'received', { kind: 'system' }));
  return reference;
};

/** A walk-in order entered by the attendant, awaiting payment. */
const entered = async (extra: object = {}): Promise<string> => {
  const res = await staff.call('POST', '/counter/orders', {
    cookie: cookie.attendant,
    body: { items: pickupItems, ...extra },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
};

const confirm = async (who: Who, code: string, body: object) => {
  const res = await staff.call('POST', `/counter/orders/${code}/confirm-payment`, {
    cookie: cookie[who],
    body,
  });
  expect(res.status).toBe(200);
};

const act = async (who: Who, code: string, action: string, body?: unknown) => {
  const res = await staff.call('POST', `/kitchen/orders/${code}/${action}`, {
    cookie: cookie[who],
    body,
  });
  expect(res.status, action).toBe(200);
};

const receipt = (who: Who | null, code: string) =>
  staff.call('GET', `/kitchen/orders/${code}/receipt`, who === null ? {} : { cookie: cookie[who] });

const receiptOf = async (who: Who, code: string): Promise<Receipt> => {
  const res = await receipt(who, code);
  expect(res.status).toBe(200);
  return (await res.json()) as Receipt;
};

// --- access ----------------------------------------------------------------------------------

describe('GET /api/kitchen/orders/{code}/receipt: who may ask', () => {
  it('needs a staff session', async () => {
    const code = await placed();
    await paidOnline(code);
    const res = await receipt(null, code);
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('UNAUTHENTICATED');
    const asCustomer = await staff.call('GET', `/kitchen/orders/${code}/receipt`, {
      cookie: customer.cookie,
    });
    expect(asCustomer.status).toBe(401);
  });

  it('is for the attendant and admin only, never cached', async () => {
    const code = await placed();
    await paidOnline(code);
    for (const who of ['chef', 'driver'] as const) {
      const res = await receipt(who, code);
      expect(res.status, who).toBe(403);
      expect((await errorOf(res)).code).toBe('FORBIDDEN');
    }
    for (const who of ['attendant', 'admin'] as const) {
      const res = await receipt(who, code);
      expect(res.status, who).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('refuses a malformed code and answers 404 for an unknown one', async () => {
    const bad = await receipt('admin', 'not-a-code');
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).field).toBe('code');
    const unknown = await receipt('admin', 'ES-000000');
    expect(unknown.status).toBe(404);
    expect((await errorOf(unknown)).code).toBe('NOT_FOUND');
  });
});

// --- web orders ------------------------------------------------------------------------------

describe('receipt for a web order paid online', () => {
  it('has every order field, the stored prices, and the Paystack payment', async () => {
    const code = await placed();
    const reference = await paidOnline(code);
    const body = await receiptOf('attendant', code);

    for (const field of ORDER_FIELDS) expect(body, field).toHaveProperty(field);
    expect(body).toMatchObject({
      code,
      callNumber: 1,
      status: 'received',
      source: 'web',
      fulfilmentType: 'delivery',
      scheduledFor: null,
      customerName: 'Ada Obi',
      // The attendant hands the receipt over: phone and address both show, unlike on the board.
      phone: '+2348031234567',
      address: { ...ADDRESS },
      kitchenNote: 'Less pepper',
      items: [
        {
          menuItemId: ID.jollof,
          name: 'Party jollof rice',
          unitPriceKobo: 250000,
          quantity: 2,
          lineTotalKobo: 500000,
        },
        {
          menuItemId: ID.coke,
          name: 'Coke',
          unitPriceKobo: 50000,
          quantity: 1,
          lineTotalKobo: 50000,
        },
      ],
      subtotalKobo: 550000,
      packCount: 2,
      packUnitFeeKobo: 40000,
      packFeeKobo: 80000,
      deliveryFeeKobo: 100000,
      discountKobo: 0,
      totalKobo: DELIVERY_TOTAL,
      message: null,
      paidAt: PAID_AT,
      payment: {
        provider: 'paystack',
        channel: 'card',
        reference,
        cardLast4: null,
        amountReceivedKobo: null,
        // Paystack's fee, kept from the settlement: the customer paid totalKobo.
        feesKobo: PAYSTACK_FEES,
      },
      // Paid by Paystack and not yet accepted: no staff member has handled it.
      servedBy: null,
    });
    expect(body.history).toEqual([
      { status: 'awaiting_payment', at: expect.any(String) },
      { status: 'received', at: expect.any(String) },
    ]);
  });

  it('names the staff member who accepted it into the kitchen, and only their name', async () => {
    const code = await placed();
    await paidOnline(code);
    await act('chef', code, 'accept');
    const { servedBy } = await receiptOf('admin', code);
    expect(servedBy).toEqual({ name: 'Kunle Pot' });
  });

  it('keeps the prices the order was placed with after the menu changes', async () => {
    const code = await placed();
    await paidOnline(code);
    await conn.client.query('update menu_items set price_kobo = 999900 where id = $1', [ID.jollof]);
    try {
      const body = await receiptOf('admin', code);
      expect(body.totalKobo).toBe(DELIVERY_TOTAL);
      expect(body.items[0]).toMatchObject({ unitPriceKobo: 250000, lineTotalKobo: 500000 });
    } finally {
      await putMenu(conn.client);
    }
  });

  it('is 404 for an order never paid: awaiting payment or expired', async () => {
    const waiting = await placed();
    expect((await receipt('admin', waiting)).status).toBe(404);

    const expired = await placed();
    const id = await idOf(expired);
    await withTx(conn.db, (tx) => transition(tx, id, 'expired', { kind: 'system' }));
    const res = await receipt('admin', expired);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe('NOT_FOUND');
  });

  it('still answers for a paid order later rejected or cancelled; the status says so', async () => {
    const rejected = await placed();
    await paidOnline(rejected);
    await act('chef', rejected, 'reject', { reason: 'Out of rice' });
    expect(await receiptOf('admin', rejected)).toMatchObject({
      status: 'rejected',
      message: "Your order couldn't be made. We'll refund you.",
      payment: { provider: 'paystack' },
    });

    const cancelled = await placed();
    await paidOnline(cancelled);
    await act('chef', cancelled, 'accept');
    await act('chef', cancelled, 'cancel', { reason: 'Burnt the rice' });
    const body = await receiptOf('attendant', cancelled);
    expect(body).toMatchObject({ status: 'cancelled', servedBy: { name: 'Kunle Pot' } });
    // The staff's own reason is never on the receipt.
    expect(JSON.stringify(body)).not.toContain('Burnt');
  });
});

// --- walk-in orders --------------------------------------------------------------------------

describe('receipt for a walk-in order', () => {
  it('shows cash handed over, and who took the money over who entered the order', async () => {
    const code = await entered({ customerName: 'Tunde', phone: '08031234567' });
    // ₦10,000 handed over for a ₦6,300 order.
    await confirm('cashier', code, { channel: 'cash', amountReceivedKobo: 1_000_000 });
    const body = await receiptOf('attendant', code);

    for (const field of ORDER_FIELDS) expect(body, field).toHaveProperty(field);
    expect(body).toMatchObject({
      code,
      status: 'received',
      source: 'walk_in_counter',
      fulfilmentType: 'pickup',
      customerName: 'Tunde',
      phone: '+2348031234567',
      address: null,
      totalKobo: PICKUP_TOTAL,
      payment: {
        provider: 'manual',
        channel: 'cash',
        reference: null,
        cardLast4: null,
        amountReceivedKobo: 1_000_000,
        feesKobo: null,
      },
      servedBy: { name: 'Bisi Till' },
    });
    expect(Date.parse(body.paidAt!)).not.toBeNaN();
    expect(Object.keys(body.servedBy!)).toEqual(['name']);
  });

  it('shows what arrived for a transfer or card', async () => {
    const code = await entered();
    await confirm('attendant', code, {
      channel: 'bank_transfer',
      amountReceivedKobo: PICKUP_TOTAL + 5000,
    });
    expect((await receiptOf('admin', code)).payment).toEqual({
      provider: 'manual',
      channel: 'bank_transfer',
      reference: null,
      cardLast4: null,
      amountReceivedKobo: PICKUP_TOTAL + 5000,
      feesKobo: null,
    });
  });

  it('without a payment row, has payment null and names who entered the order', async () => {
    const code = await entered();
    await confirm('cashier', code, { channel: 'card', amountReceivedKobo: PICKUP_TOTAL });
    // A paid order whose payment row is missing (e.g. data from before payments were recorded).
    await conn.client.query('delete from payments where order_id = $1', [await idOf(code)]);
    expect(await receiptOf('admin', code)).toMatchObject({
      payment: null,
      servedBy: { name: 'Tola Front' },
    });
  });

  it('is 404 for a walk-in order still awaiting payment or cancelled before payment', async () => {
    const waiting = await entered();
    expect((await receipt('attendant', waiting)).status).toBe(404);

    const cancelled = await entered();
    const res = await staff.call('POST', `/counter/orders/${cancelled}/cancel`, {
      cookie: cookie.attendant,
      body: { reason: 'Transfer never arrived' },
    });
    expect(res.status).toBe(200);
    expect((await receipt('attendant', cancelled)).status).toBe(404);
  });
});
