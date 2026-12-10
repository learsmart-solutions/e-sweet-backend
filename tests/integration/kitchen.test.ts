import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { transition, type OrderStatus } from '../../src/modules/orders';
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
 * The kitchen board and the delivery steps, through the real app. Orders are placed by a real
 * customer and marked paid with orders.transition (as the payment will), then moved by staff.
 */

let conn: Connection;
let email: FakeEmail;
let shop: CustomerClient;
let staff: StaffClient;
let customer: { cookie: string };
const cookie = {} as Record<
  'admin' | 'chef' | 'chef2' | 'attendant' | 'driver' | 'driver2',
  string
>;
const staffId = {} as Record<keyof typeof cookie, string>;

const pickupBody = { ...deliveryBody, fulfilmentType: 'pickup', address: undefined };

type BoardOrder = {
  code: string;
  callNumber: number | null;
  status: OrderStatus;
  source: string;
  fulfilmentType: 'pickup' | 'delivery';
  receivedAt: string;
  customerName: string | null;
  phone: string | null;
  address: { street: string; area: string; state: string; directions: string | null } | null;
  kitchenNote: string | null;
  packCount: number;
  items: { name: string; quantity: number }[];
};
type Board = { version: number; orders: BoardOrder[] };

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  await resetCustomerTables(conn.client);
  await putMenu(conn.client);
  await setStore(conn.client);

  email = new FakeEmail();
  shop = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
  const who = await verifiedCustomer(shop, email);
  const res = await shop.updateMe(who.cookie, {
    firstName: 'Ada',
    lastName: 'Obi',
    phone: '08031234567',
  });
  expect(res.status).toBe(200);
  customer = who;

  staff = staffClient();
  const admin = await makeAdmin(conn.db);
  cookie.admin = await signedIn(staff, admin);
  staffId.admin = admin.id;
  for (const [name, role] of [
    ['chef', 'chef'],
    ['chef2', 'chef'],
    ['attendant', 'attendant'],
    ['driver', 'driver'],
    ['driver2', 'driver'],
  ] as const) {
    const member = await makeStaff(conn.db, staff, role);
    cookie[name] = await signedIn(staff, member);
    staffId[name] = member.id;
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

/** A customer's order, awaiting payment. */
const placed = async (body: object = deliveryBody): Promise<string> => {
  const res = await shop.call('POST', '/orders', {
    cookie: customer.cookie,
    body,
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
};

const idOf = async (code: string) =>
  (await conn.client.query<{ id: string }>('select id from orders where code = $1', [code]))
    .rows[0]!.id;

/** Marks an order paid, as the payment confirmation will. */
const pay = async (code: string) => {
  const id = await idOf(code);
  await withTx(conn.db, (tx) => transition(tx, id, 'received', { kind: 'system' }));
};

/** A placed and paid order, on the board in `received`. */
const paid = async (body: object = deliveryBody): Promise<string> => {
  const code = await placed(body);
  await pay(code);
  return code;
};

const statusOf = async (code: string) =>
  (await conn.client.query('select status from orders where code = $1', [code])).rows[0]!
    .status as OrderStatus;

type Who = keyof typeof cookie;
const board = (who: Who, since?: number | string) =>
  staff.call('GET', `/kitchen/orders${since === undefined ? '' : `?since=${since}`}`, {
    cookie: cookie[who],
  });
const boardOf = async (who: Who): Promise<Board> => {
  const res = await board(who);
  expect(res.status).toBe(200);
  return (await res.json()) as Board;
};
const act = (who: Who | null, code: string, action: string, body?: unknown) =>
  staff.call('POST', `/kitchen/orders/${code}/${action}`, {
    ...(who === null ? {} : { cookie: cookie[who] }),
    body,
  });

describe('GET /api/kitchen/orders', () => {
  it('needs a staff session', async () => {
    const res = await staff.call('GET', '/kitchen/orders');
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('UNAUTHENTICATED');
  });

  it('is not open to a customer session', async () => {
    const res = await staff.call('GET', '/kitchen/orders', { cookie: customer.cookie });
    expect(res.status).toBe(401);
  });

  it('is open to every staff role and is never cached', async () => {
    for (const who of ['admin', 'chef', 'attendant', 'driver'] as const) {
      const res = await board(who);
      expect(res.status, who).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('shows paid orders still in progress, oldest paid first, and nothing unpaid or finished', async () => {
    const first = await paid();
    const second = await paid(pickupBody);
    const unpaid = await placed();
    const done = await paid(pickupBody);
    for (const action of ['accept', 'ready', 'collected']) {
      expect((await act('admin', done, action)).status).toBe(200);
    }
    const rejected = await paid();
    expect((await act('chef', rejected, 'reject', { reason: 'Out of rice' })).status).toBe(200);

    const { orders } = await boardOf('chef');
    expect(orders.map((o) => o.code)).toEqual([first, second]);
    expect(orders.map((o) => o.code)).not.toContain(unpaid);
  });

  it('shows what the kitchen needs: call-out number, items, packs and the note', async () => {
    const code = await paid();
    const [order] = (await boardOf('chef')).orders;
    expect(order).toMatchObject({
      code,
      callNumber: 1,
      status: 'received',
      source: 'web',
      fulfilmentType: 'delivery',
      customerName: 'Ada Obi',
      kitchenNote: 'Less pepper',
      packCount: 2,
      items: [
        { name: 'Party jollof rice', quantity: 2 },
        { name: 'Coke', quantity: 1 },
      ],
    });
    expect(Date.parse(order!.receivedAt)).not.toBeNaN();
  });

  it('shows contact details by role: admin both, the attendant the phone, chef and drivers neither', async () => {
    await paid();
    const [forAdmin] = (await boardOf('admin')).orders;
    expect(forAdmin).toMatchObject({ phone: '+2348031234567', address: { ...ADDRESS } });
    const [forAttendant] = (await boardOf('attendant')).orders;
    expect(forAttendant).toMatchObject({ phone: '+2348031234567', address: null });
    for (const who of ['chef', 'driver'] as const) {
      const [order] = (await boardOf(who)).orders;
      expect(order, who).toMatchObject({ phone: null, address: null });
    }
  });

  it('never shows an address on a pickup order', async () => {
    await paid(pickupBody);
    const [order] = (await boardOf('admin')).orders;
    expect(order).toMatchObject({ phone: '+2348031234567', address: null });
  });

  it('answers 304 with no body while nothing has changed, and 200 once something has', async () => {
    const code = await paid();
    const { version } = await boardOf('chef');

    const same = await board('chef', version);
    expect(same.status).toBe(304);
    expect(await same.text()).toBe('');

    expect((await act('chef', code, 'accept')).status).toBe(200);
    const changed = await board('chef', version);
    expect(changed.status).toBe(200);
    const after = (await changed.json()) as Board;
    expect(after.version).toBeGreaterThan(version);
    expect(after.orders[0]).toMatchObject({ code, status: 'preparing' });
  });

  it('answers 200 for a version it has not reached (the board restarts from the full list)', async () => {
    await paid();
    const { version } = await boardOf('chef');
    expect((await board('chef', version + 1000)).status).toBe(200);
  });

  it('refuses a since that is not a whole number', async () => {
    for (const since of ['abc', '-1', '1.5']) {
      const res = await board('chef', since);
      expect(res.status, since).toBe(422);
      expect((await errorOf(res)).field).toBe('since');
    }
  });
});

describe('kitchen moves', () => {
  it('accepts and marks ready, recording who did it', async () => {
    const code = await paid();
    const accepted = await act('chef', code, 'accept');
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ code, status: 'preparing' });

    const ready = await act('chef', code, 'ready');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ code, status: 'ready' });

    const events = await conn.client.query(
      `select to_status, actor_kind, actor_id, actor_role from order_events
         where order_id = $1 and to_status in ('preparing', 'ready') order by id`,
      [await idOf(code)],
    );
    expect(events.rows).toEqual([
      {
        to_status: 'preparing',
        actor_kind: 'staff',
        actor_id: staffId.chef,
        actor_role: 'chef',
      },
      { to_status: 'ready', actor_kind: 'staff', actor_id: staffId.chef, actor_role: 'chef' },
    ]);
  });

  it('rejects only with a reason, stores it, and takes the order off the board', async () => {
    const code = await paid();
    expect((await act('chef', code, 'reject')).status).toBe(422);
    for (const body of [{}, { reason: '   ' }]) {
      const res = await act('chef', code, 'reject', body);
      expect(res.status).toBe(422);
      expect((await errorOf(res)).field).toBe('reason');
    }
    expect(await statusOf(code)).toBe('received');

    const res = await act('chef', code, 'reject', { reason: 'Out of rice' });
    expect(res.status).toBe(200);
    const row = await conn.client.query('select status, close_reason from orders where code = $1', [
      code,
    ]);
    expect(row.rows[0]).toEqual({ status: 'rejected', close_reason: 'Out of rice' });
    expect((await boardOf('chef')).orders).toEqual([]);
  });

  it('never moves an unpaid order: the kitchen cannot accept or reject it', async () => {
    const code = await placed();
    expect((await act('chef', code, 'accept')).status).toBe(409);
    expect((await act('chef', code, 'reject', { reason: 'No' })).status).toBe(409);
    expect(await statusOf(code)).toBe('awaiting_payment');
  });

  it('does not skip a step: ready before accept is refused', async () => {
    const code = await paid();
    const res = await act('chef', code, 'ready');
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('INVALID_STATE_TRANSITION');
    expect(await statusOf(code)).toBe('received');
  });

  it('moves an order once when two cooks accept it at the same moment', async () => {
    const code = await paid();
    const results = await Promise.all([act('chef', code, 'accept'), act('chef2', code, 'accept')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const events = await conn.client.query(
      `select count(*)::int as n from order_events where order_id = $1 and to_status = 'preparing'`,
      [await idOf(code)],
    );
    expect(events.rows[0].n).toBe(1);
  });
});

describe('delivery and pickup moves', () => {
  /** An order the kitchen has accepted and marked ready. */
  const readyOrder = async (body: object = deliveryBody) => {
    const code = await paid(body);
    expect((await act('chef', code, 'accept')).status).toBe(200);
    expect((await act('chef', code, 'ready')).status).toBe(200);
    return code;
  };

  it('dispatch sends a delivery out and marks it delivered', async () => {
    const code = await readyOrder();
    const out = await act('driver', code, 'out-for-delivery');
    expect(out.status).toBe(200);
    expect(await out.json()).toMatchObject({ code, status: 'out_for_delivery' });
    const delivered = await act('driver', code, 'delivered');
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toMatchObject({ code, status: 'completed' });
  });

  it('the driver who picks a delivery up owns it: sees its contact details, others do not', async () => {
    const code = await readyOrder();
    const ready = (await boardOf('driver')).orders.find((o) => o.code === code);
    expect(ready).toMatchObject({ status: 'ready', phone: null, address: null });

    expect((await act('driver', code, 'out-for-delivery')).status).toBe(200);
    const assigned = await conn.client.query(
      'select assigned_rider_id from orders where code = $1',
      [code],
    );
    expect(assigned.rows[0]).toEqual({ assigned_rider_id: staffId.driver });

    const mine = (await boardOf('driver')).orders.find((o) => o.code === code);
    expect(mine).toMatchObject({ phone: '+2348031234567', address: { ...ADDRESS } });
    expect((await boardOf('driver2')).orders.map((o) => o.code)).not.toContain(code);
    // The kitchen still sees it go out, without contact details.
    expect((await boardOf('chef')).orders.find((o) => o.code === code)).toMatchObject({
      phone: null,
    });
  });

  it("refuses another driver's delivered or failed delivery; admin can finish it", async () => {
    const code = await readyOrder();
    expect((await act('driver', code, 'out-for-delivery')).status).toBe(200);
    for (const [action, body] of [
      ['delivered', undefined],
      ['delivery-failed', { reason: 'x' }],
    ] as const) {
      const res = await act('driver2', code, action, body);
      expect(res.status, action).toBe(403);
      expect((await errorOf(res)).code).toBe('FORBIDDEN');
    }
    expect(await statusOf(code)).toBe('out_for_delivery');
    expect((await act('admin', code, 'delivered')).status).toBe(200);
    expect(await statusOf(code)).toBe('completed');
  });

  it('gives a delivery to one driver when two pick it up at the same moment', async () => {
    const code = await readyOrder();
    const [a, b] = await Promise.all([
      act('driver', code, 'out-for-delivery'),
      act('driver2', code, 'out-for-delivery'),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? staffId.driver : staffId.driver2;
    const row = await conn.client.query('select assigned_rider_id from orders where code = $1', [
      code,
    ]);
    expect(row.rows[0]).toEqual({ assigned_rider_id: winner });
  });

  it('the counter sends an order to the kitchen and hands it over when collected', async () => {
    const code = await paid(pickupBody);
    expect((await act('attendant', code, 'accept')).status).toBe(200);
    expect((await act('chef', code, 'ready')).status).toBe(200);
    expect((await act('attendant', code, 'collected')).status).toBe(200);
    expect(await statusOf(code)).toBe('completed');
  });

  it('the counter can turn a paid order away, with a reason', async () => {
    const code = await paid();
    expect((await act('attendant', code, 'reject', { reason: 'Closing early' })).status).toBe(200);
    expect(await statusOf(code)).toBe('rejected');
  });

  it('a failed delivery needs a reason, cancels the order with it, and takes it off the board', async () => {
    const code = await readyOrder();
    expect((await act('driver', code, 'out-for-delivery')).status).toBe(200);
    expect((await act('driver', code, 'delivery-failed')).status).toBe(422);
    for (const body of [{}, { reason: '  ' }]) {
      const res = await act('driver', code, 'delivery-failed', body);
      expect(res.status).toBe(422);
      expect((await errorOf(res)).field).toBe('reason');
    }
    expect(await statusOf(code)).toBe('out_for_delivery');

    const res = await act('driver', code, 'delivery-failed', {
      reason: 'Customer unreachable',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code, status: 'cancelled' });
    const row = await conn.client.query('select status, close_reason from orders where code = $1', [
      code,
    ]);
    expect(row.rows[0]).toEqual({ status: 'cancelled', close_reason: 'Customer unreachable' });
    expect((await boardOf('driver')).orders.map((o) => o.code)).not.toContain(code);
  });

  it('rejecting or failing to deliver a paid order queues exactly one alert to support', async () => {
    const alertsFor = async (code: string) =>
      (
        await conn.client.query<{ payload: Record<string, unknown> }>(
          `select payload from notification_outbox
           where kind = 'payment_needs_attention' and payload->>'orderCode' = $1`,
          [code],
        )
      ).rows.map((r) => r.payload);

    const rejected = await paid();
    expect((await act('chef', rejected, 'reject', { reason: 'Out of gas' })).status).toBe(200);
    expect((await act('chef', rejected, 'reject', { reason: 'Out of gas' })).status).toBe(409);
    expect(await alertsFor(rejected)).toEqual([
      expect.objectContaining({ reason: 'REJECTED_AFTER_PAYMENT', note: 'Out of gas' }),
    ]);

    const failed = await readyOrder();
    expect((await act('driver', failed, 'out-for-delivery')).status).toBe(200);
    const body = { reason: 'Customer unreachable' };
    expect((await act('driver', failed, 'delivery-failed', body)).status).toBe(200);
    expect((await act('driver', failed, 'delivery-failed', body)).status).toBe(409);
    expect(await alertsFor(failed)).toEqual([
      expect.objectContaining({
        reason: 'DELIVERY_FAILED_AFTER_PAYMENT',
        note: 'Customer unreachable',
      }),
    ]);
  });

  it('staff cancel an order being prepared or ready, with a reason, and it leaves the board', async () => {
    const preparing = await paid();
    expect((await act('chef', preparing, 'accept')).status).toBe(200);
    for (const body of [undefined, {}, { reason: '  ' }]) {
      const res = await act('chef', preparing, 'cancel', body);
      expect(res.status).toBe(422);
    }
    expect(await statusOf(preparing)).toBe('preparing');
    const res = await act('chef', preparing, 'cancel', { reason: 'Burnt, no more rice' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code: preparing, status: 'cancelled' });
    const row = await conn.client.query('select close_reason from orders where code = $1', [
      preparing,
    ]);
    expect(row.rows[0]).toEqual({ close_reason: 'Burnt, no more rice' });
    expect((await boardOf('chef')).orders.map((o) => o.code)).not.toContain(preparing);

    const ready = await readyOrder(pickupBody);
    expect((await act('attendant', ready, 'cancel', { reason: 'Not collected' })).status).toBe(200);
    expect(await statusOf(ready)).toBe('cancelled');
  });

  it('refuses a cancel before the kitchen accepted it or once it is out for delivery', async () => {
    const received = await paid();
    const early = await act('chef', received, 'cancel', { reason: 'x' });
    expect(early.status).toBe(409);
    expect((await errorOf(early)).code).toBe('INVALID_STATE_TRANSITION');
    expect(await statusOf(received)).toBe('received');

    const out = await readyOrder();
    expect((await act('driver', out, 'out-for-delivery')).status).toBe(200);
    expect((await act('admin', out, 'cancel', { reason: 'x' })).status).toBe(409);
    expect(await statusOf(out)).toBe('out_for_delivery');
  });

  it('a cancelled paid order queues one alert to support, with the reason', async () => {
    const code = await readyOrder();
    const body = { reason: 'Customer asked to cancel' };
    expect((await act('admin', code, 'cancel', body)).status).toBe(200);
    expect((await act('admin', code, 'cancel', body)).status).toBe(409);
    const alerts = await conn.client.query<{ payload: Record<string, unknown> }>(
      `select payload from notification_outbox
       where kind = 'payment_needs_attention' and payload->>'orderCode' = $1`,
      [code],
    );
    expect(alerts.rows.map((r) => r.payload)).toEqual([
      expect.objectContaining({
        reason: 'CANCELLED_AFTER_PAYMENT',
        note: 'Customer asked to cancel',
      }),
    ]);
  });

  it('refuses a failed delivery for an order not out for delivery, or a pickup order', async () => {
    const delivery = await readyOrder();
    const notOut = await act('driver', delivery, 'delivery-failed', { reason: 'x' });
    expect(notOut.status).toBe(409);
    expect((await errorOf(notOut)).code).toBe('INVALID_STATE_TRANSITION');
    expect(await statusOf(delivery)).toBe('ready');

    const pickup = await readyOrder(pickupBody);
    expect((await act('admin', pickup, 'delivery-failed', { reason: 'x' })).status).toBe(409);
    expect(await statusOf(pickup)).toBe('ready');
  });

  it('the counter hands over a pickup order: collected', async () => {
    const code = await readyOrder(pickupBody);
    const res = await act('attendant', code, 'collected');
    expect(res.status).toBe(200);
    expect(await statusOf(code)).toBe('completed');
  });

  it('does not mark a ready pickup order delivered, nor a delivery order collected', async () => {
    const pickup = await readyOrder(pickupBody);
    expect((await act('driver', pickup, 'delivered')).status).toBe(409);
    expect((await act('driver', pickup, 'out-for-delivery')).status).toBe(409);
    expect(await statusOf(pickup)).toBe('ready');

    const delivery = await readyOrder();
    // Collected is the counter's move (a driver gets 403 for it, in "who may do what").
    expect((await act('attendant', delivery, 'collected')).status).toBe(409);
    expect(await statusOf(delivery)).toBe('ready');
  });

  it('lets an admin make every move', async () => {
    const delivery = await paid();
    for (const action of ['accept', 'ready', 'out-for-delivery', 'delivered']) {
      expect((await act('admin', delivery, action)).status, action).toBe(200);
    }
    const pickup = await paid(pickupBody);
    for (const action of ['accept', 'ready', 'collected']) {
      expect((await act('admin', pickup, action)).status, action).toBe(200);
    }
  });
});

describe('who may do what', () => {
  // Each move with the roles that may NOT make it. The order is put in the move's from-status
  // first, so a 403 here can only come from the role check.
  const refused: [action: string, from: OrderStatus, fulfilment: 'pickup' | 'delivery', Who[]][] = [
    ['accept', 'received', 'delivery', ['driver']],
    ['reject', 'received', 'delivery', ['driver']],
    ['ready', 'preparing', 'delivery', ['attendant', 'driver']],
    ['out-for-delivery', 'ready', 'delivery', ['chef', 'attendant']],
    ['delivered', 'out_for_delivery', 'delivery', ['chef', 'attendant']],
    ['delivery-failed', 'out_for_delivery', 'delivery', ['chef', 'attendant']],
    ['collected', 'ready', 'pickup', ['chef', 'driver']],
    ['cancel', 'preparing', 'delivery', ['driver']],
    ['cancel', 'ready', 'pickup', ['driver']],
  ];

  const orderIn = async (status: OrderStatus, fulfilment: 'pickup' | 'delivery') => {
    const code = await paid(fulfilment === 'pickup' ? pickupBody : deliveryBody);
    const steps: Partial<Record<OrderStatus, string[]>> = {
      received: [],
      preparing: ['accept'],
      ready: ['accept', 'ready'],
      out_for_delivery: ['accept', 'ready', 'out-for-delivery'],
    };
    for (const action of steps[status]!) {
      expect((await act('admin', code, action)).status).toBe(200);
    }
    return code;
  };

  for (const [action, from, fulfilment, roles] of refused) {
    it(`refuses ${action} for ${roles.join(' and ')}, and changes nothing`, async () => {
      const code = await orderIn(from, fulfilment);
      for (const who of roles) {
        const res = await act(
          who,
          code,
          action,
          ['reject', 'delivery-failed', 'cancel'].includes(action) ? { reason: 'x' } : undefined,
        );
        expect(res.status, who).toBe(403);
        expect((await errorOf(res)).code).toBe('FORBIDDEN');
      }
      expect(await statusOf(code)).toBe(from);
    });
  }

  it('needs a staff session for every move', async () => {
    const code = await paid();
    const res = await act(null, code, 'accept');
    expect(res.status).toBe(401);
    expect(await statusOf(code)).toBe('received');
  });

  it('refuses a move sent from another site (CSRF)', async () => {
    const code = await paid();
    const res = await staff.call('POST', `/kitchen/orders/${code}/accept`, {
      cookie: cookie.chef,
      origin: 'https://evil.test',
    });
    expect(res.status).toBe(403);
    expect(await statusOf(code)).toBe('received');
  });

  it('answers 404 for an unknown order and 422 for a malformed code', async () => {
    expect((await act('chef', 'ES-000000', 'accept')).status).toBe(404);
    const bad = await act('chef', 'not-a-code', 'accept');
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).field).toBe('code');
  });
});

describe('customer tracking', () => {
  it('shows the customer each step the kitchen and dispatch made', async () => {
    const code = await paid();
    for (const action of ['accept', 'ready', 'out-for-delivery']) {
      expect((await act('admin', code, action)).status).toBe(200);
    }
    const res = await shop.call('GET', `/orders/${code}`, { cookie: customer.cookie });
    expect(res.status).toBe(200);
    const order = (await res.json()) as { status: string; history: { status: string }[] };
    expect(order.status).toBe('out_for_delivery');
    expect(order.history.map((h) => h.status)).toEqual([
      'awaiting_payment',
      'received',
      'preparing',
      'ready',
      'out_for_delivery',
    ]);
  });

  it("gives the customer a fixed message on a rejected or cancelled paid order, never the staff's reason", async () => {
    const view = async (code: string) =>
      (await (await shop.call('GET', `/orders/${code}`, { cookie: customer.cookie })).json()) as {
        status: string;
        message: string | null;
      };

    const rejected = await paid();
    expect(
      (await act('chef', rejected, 'reject', { reason: 'Gas ran out, sorry Ada' })).status,
    ).toBe(200);
    expect(await view(rejected)).toMatchObject({
      status: 'rejected',
      message: "Your order couldn't be made. We'll refund you.",
    });

    const cancelled = await paid();
    expect((await act('chef', cancelled, 'accept')).status).toBe(200);
    expect((await act('chef', cancelled, 'cancel', { reason: 'Burnt the rice' })).status).toBe(200);
    expect(await view(cancelled)).toMatchObject({
      status: 'cancelled',
      message: "Your order was cancelled. We'll refund you.",
    });

    const going = await paid();
    expect(await view(going)).toMatchObject({ status: 'received', message: null });

    for (const code of [rejected, cancelled]) {
      const body = JSON.stringify(await view(code));
      expect(body).not.toContain('Gas ran out');
      expect(body).not.toContain('Burnt');
    }
  });
});
