import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanUpIdempotencyKeys,
  transition,
  type OrderActor,
  type OrderStatus,
} from '../../src/modules/orders';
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
  DELIVERY_FEE,
  DELIVERY_TOTAL,
  ID,
  NOON,
  PACK_FEE,
  TODAY,
  deliveryBody,
  putMenu,
  restoreMenuAndStore,
  setStore,
} from './order-fixtures';

let conn: Connection;
let other: Connection;
let email: FakeEmail;
let client: CustomerClient;

beforeAll(async () => {
  conn = await connect();
  other = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  await conn.client.query('truncate order_day_numbers');
  await putMenu(conn.client);
  await setStore(conn.client);
  email = new FakeEmail();
  client = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON) });
});
afterAll(async () => {
  if (conn) {
    // Leave the database as a fresh migration does: no customers, no menu, the default settings.
    await resetCustomerTables(conn.client);
    await restoreMenuAndStore(conn.client);
  }
  await other?.end();
  await conn?.end();
});

/** A signed-in customer with a complete profile (names and phone). */
const completeCustomer = async (c: CustomerClient = client) => {
  const who = await verifiedCustomer(c, email);
  const res = await c.updateMe(who.cookie, {
    firstName: 'Ada',
    lastName: 'Obi',
    phone: '08031234567',
  });
  expect(res.status).toBe(200);
  return who;
};

const placeOrder = (
  cookie: string,
  body: unknown,
  key: string | null = randomUUID(),
  c: CustomerClient = client,
) =>
  c.call('POST', '/orders', {
    cookie,
    body,
    headers: key === null ? {} : { 'Idempotency-Key': key },
  });

const count = async (sql: string, params: unknown[] = []) =>
  Number((await conn.client.query(sql, params)).rows[0].n);

type Order = { code: string; status: OrderStatus; totalKobo: number } & Record<string, unknown>;
const orderIdOf = async (code: string) =>
  (await conn.client.query<{ id: string }>('select id from orders where code = $1', [code]))
    .rows[0]!.id;

describe('POST /api/orders', () => {
  it('needs a session', async () => {
    const res = await client.call('POST', '/orders', {
      body: deliveryBody,
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(res.status).toBe(401);
  });

  it('needs a complete profile', async () => {
    const who = await verifiedCustomer(client, email);
    const res = await placeOrder(who.cookie, deliveryBody);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('PROFILE_INCOMPLETE');
    expect(await count('select count(*) as n from orders')).toBe(0);
  });

  it('needs an Idempotency-Key that is a UUID', async () => {
    const who = await completeCustomer();
    for (const key of [null, 'not-a-uuid']) {
      const res = await placeOrder(who.cookie, deliveryBody, key);
      expect(res.status, String(key)).toBe(422);
      expect(await errorOf(res)).toMatchObject({
        code: 'VALIDATION_ERROR',
        field: 'Idempotency-Key',
      });
    }
    expect(await count('select count(*) as n from orders')).toBe(0);
  });

  it('places an order awaiting payment, priced by the server, with copies of names and prices', async () => {
    const who = await completeCustomer();
    const res = await placeOrder(who.cookie, {
      ...deliveryBody,
      items: deliveryBody.items.map((line) => ({ ...line, unitPriceKobo: 1 })),
      totalKobo: 1,
      discountKobo: 500000,
    });
    expect(res.status).toBe(201);
    const order = (await res.json()) as Order;
    expect(order).toMatchObject({
      status: 'awaiting_payment',
      fulfilmentType: 'delivery',
      scheduledFor: null,
      customerName: 'Ada Obi',
      phone: '+2348031234567',
      address: ADDRESS,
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
      packUnitFeeKobo: PACK_FEE,
      packFeeKobo: 80000,
      deliveryFeeKobo: DELIVERY_FEE,
      discountKobo: 0,
      totalKobo: DELIVERY_TOTAL,
      history: [{ status: 'awaiting_payment' }],
    });
    expect(order.code).toMatch(/^ES-[0-9]{6}$/);

    const { rows } = await conn.client.query(
      `select o.source, o.user_id, o.total_kobo::int as total,
              (select count(*)::int from order_items i where i.order_id = o.id and i.needs_pack) as packed_lines,
              (select json_agg(json_build_object('from', e.from_status, 'to', e.to_status, 'kind', e.actor_kind))
                 from order_events e where e.order_id = o.id) as events
         from orders o where o.code = $1`,
      [order.code],
    );
    expect(rows[0]).toEqual({
      source: 'web',
      user_id: who.id,
      total: DELIVERY_TOTAL,
      packed_lines: 1,
      events: [{ from: null, to: 'awaiting_payment', kind: 'customer' }],
    });
  });

  it('keeps the price it was placed with after the menu changes', async () => {
    const who = await completeCustomer();
    const placed = (await (await placeOrder(who.cookie, deliveryBody)).json()) as Order;
    await conn.client.query(
      `update menu_items set price_kobo = 999900, name = 'Renamed' where id = $1`,
      [ID.jollof],
    );
    await conn.client.query(
      'update store_settings set pack_unit_fee_kobo = 99900, delivery_fee_kobo = 99900',
    );
    const res = await client.call('GET', `/orders/${placed.code}`, { cookie: who.cookie });
    expect(await res.json()).toMatchObject({
      items: [{ name: 'Party jollof rice', unitPriceKobo: 250000 }, { name: 'Coke' }],
      packUnitFeeKobo: PACK_FEE,
      deliveryFeeKobo: DELIVERY_FEE,
      totalKobo: DELIVERY_TOTAL,
    });
  });

  it('uses a phone given with the order instead of the profile one', async () => {
    const who = await completeCustomer();
    const res = await placeOrder(who.cookie, { ...deliveryBody, phone: '0809 000 0001' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ phone: '+2348090000001' });
  });

  it('refuses a phone that is not Nigerian', async () => {
    const who = await completeCustomer();
    const res = await placeOrder(who.cookie, { ...deliveryBody, phone: '+447700900123' });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'INVALID_PHONE', field: 'phone' });
  });

  it('needs an address for delivery and refuses one for pickup', async () => {
    const who = await completeCustomer();
    const noAddress: Record<string, unknown> = { ...deliveryBody };
    delete noAddress.address;
    let res = await placeOrder(who.cookie, noAddress);
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'address' });

    res = await placeOrder(who.cookie, { ...deliveryBody, fulfilmentType: 'pickup' });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'address' });
    expect(await count('select count(*) as n from orders')).toBe(0);
  });

  it('takes a saved address as it is: directions null, and the extra fields are ignored', async () => {
    const who = await completeCustomer();
    const saved = await (
      await client.call('POST', '/me/addresses', {
        cookie: who.cookie,
        body: { label: 'Home', street: '20A Idiroko Road', area: 'Sango Otta' },
      })
    ).json();
    expect(saved).toMatchObject({ state: 'Ogun', directions: null });

    const res = await placeOrder(who.cookie, { ...deliveryBody, address: saved });

    expect(res.status).toBe(201);
    expect(((await res.json()) as Order).address).toEqual({
      street: '20A Idiroko Road',
      area: 'Sango Otta',
      state: 'Ogun',
      directions: null,
    });
  });

  it('a delivery address with no state is in Ogun; any other state is refused', async () => {
    const who = await completeCustomer();
    const noState: Record<string, unknown> = { ...ADDRESS };
    delete noState.state;
    const placed = await placeOrder(who.cookie, { ...deliveryBody, address: noState });
    expect(placed.status).toBe(201);
    expect(((await placed.json()) as Order).address).toMatchObject({ state: 'Ogun' });

    const res = await placeOrder(who.cookie, {
      ...deliveryBody,
      address: { ...ADDRESS, state: 'Lagos' },
    });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'address.state' });
  });

  it('places a pickup order with no delivery fee and no address', async () => {
    const who = await completeCustomer();
    const res = await placeOrder(who.cookie, {
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 1 }],
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      address: null,
      deliveryFeeKobo: 0,
      totalKobo: 340000,
    });
  });

  it('refuses while the store is paused and writes nothing', async () => {
    const who = await completeCustomer();
    await setStore(conn.client, { paused: true });
    const res = await placeOrder(who.cookie, deliveryBody);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('STORE_CLOSED');
    expect(await count('select count(*) as n from orders')).toBe(0);
    expect(await count('select count(*) as n from idempotency_keys')).toBe(0);
  });

  it('refuses a sold-out item and writes nothing', async () => {
    const who = await completeCustomer();
    await conn.client.query('update menu_items set sold_out_on = $1 where id = $2', [
      TODAY,
      ID.jollof,
    ]);
    const res = await placeOrder(who.cookie, deliveryBody);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
      field: 'items.0.menuItemId',
    });
    expect(await count('select count(*) as n from orders')).toBe(0);
  });

  it('can be retried: same key and body give the same order, even after the store pauses', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    const first = await placeOrder(who.cookie, deliveryBody, key);
    expect(first.status).toBe(201);
    const placed = (await first.json()) as Order;

    await setStore(conn.client, { paused: true });
    const again = await placeOrder(who.cookie, deliveryBody, key);
    expect(again.status).toBe(200);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect(((await again.json()) as Order).code).toBe(placed.code);
    expect(await count('select count(*) as n from orders')).toBe(1);
  });

  it('treats the same body with its keys in another order as the same request', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    const placed = (await (await placeOrder(who.cookie, deliveryBody, key)).json()) as Order;
    const reordered = {
      kitchenNote: deliveryBody.kitchenNote,
      address: {
        directions: ADDRESS.directions,
        state: ADDRESS.state,
        area: ADDRESS.area,
        street: ADDRESS.street,
      },
      items: deliveryBody.items.map(({ quantity, menuItemId }) => ({ quantity, menuItemId })),
      fulfilmentType: 'delivery',
    };
    const again = await placeOrder(who.cookie, reordered, key);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Order).code).toBe(placed.code);
  });

  it('refuses the same key with a different body', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    expect((await placeOrder(who.cookie, deliveryBody, key)).status).toBe(201);
    const changed = { ...deliveryBody, items: [{ menuItemId: ID.jollof, quantity: 3 }] };
    const res = await placeOrder(who.cookie, changed, key);
    expect(res.status).toBe(422);
    expect((await errorOf(res)).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await count('select count(*) as n from orders')).toBe(1);
  });

  it('scopes a key to its customer: another customer using it places their own order', async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    const key = randomUUID();
    const a = (await (await placeOrder(ada.cookie, deliveryBody, key)).json()) as Order;
    const res = await placeOrder(bola.cookie, deliveryBody, key);
    expect(res.status).toBe(201);
    expect(((await res.json()) as Order).code).not.toBe(a.code);
    expect(await count('select count(*) as n from orders')).toBe(2);
  });

  it('creates one order when the same request arrives several times at once', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => placeOrder(who.cookie, deliveryBody, key)),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 201]);
    const codes = new Set(
      await Promise.all(responses.map(async (r) => ((await r.json()) as Order).code)),
    );
    expect(codes.size).toBe(1);
    expect(await count('select count(*) as n from orders')).toBe(1);
    expect(await count('select count(*) as n from idempotency_keys')).toBe(1);
    expect(await count('select count(*) as n from order_events')).toBe(1);
  });
});

describe('GET /api/orders/:code and /api/me/orders', () => {
  it('shows a customer their own order, and nobody else', async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    const placed = (await (await placeOrder(ada.cookie, deliveryBody)).json()) as Order;

    const own = await client.call('GET', `/orders/${placed.code}`, { cookie: ada.cookie });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual(placed);

    const notTheirs = await client.call('GET', `/orders/${placed.code}`, { cookie: bola.cookie });
    expect(notTheirs.status).toBe(404);
    expect((await errorOf(notTheirs)).code).toBe('NOT_FOUND');

    expect((await client.call('GET', `/orders/${placed.code}`)).status).toBe(401);
    expect((await client.call('GET', '/orders/ES-000000', { cookie: ada.cookie })).status).toBe(
      404,
    );
  });

  it('lists only the customer’s own orders, newest first', async () => {
    const ada = await completeCustomer();
    const bola = await completeCustomer();
    const first = (await (await placeOrder(ada.cookie, deliveryBody)).json()) as Order;
    const second = (await (
      await placeOrder(ada.cookie, {
        fulfilmentType: 'pickup',
        items: [{ menuItemId: ID.suya, quantity: 2 }],
      })
    ).json()) as Order;
    await placeOrder(bola.cookie, deliveryBody);

    const res = await client.call('GET', '/me/orders', { cookie: ada.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      orders: [
        {
          code: second.code,
          callNumber: null,
          status: 'awaiting_payment',
          fulfilmentType: 'pickup',
          placedAt: second.placedAt,
          itemCount: 2,
          totalKobo: second.totalKobo,
        },
        {
          code: first.code,
          callNumber: null,
          status: 'awaiting_payment',
          fulfilmentType: 'delivery',
          placedAt: first.placedAt,
          itemCount: 3,
          totalKobo: DELIVERY_TOTAL,
        },
      ],
    });
    expect((await client.call('GET', '/me/orders')).status).toBe(401);
  });
});

describe('orders.transition', () => {
  const SYSTEM: OrderActor = { kind: 'system' };

  /** A placed order's id (awaiting payment). */
  const placedOrderId = async (body: object = deliveryBody) => {
    const who = await completeCustomer();
    const order = (await (await placeOrder(who.cookie, body)).json()) as Order;
    return orderIdOf(order.code);
  };
  const move = (
    id: string,
    to: OrderStatus,
    actor: OrderActor = SYSTEM,
    reason?: string,
    db = conn.db,
  ) => withTx(db, (tx) => transition(tx, id, to, actor, { reason }));
  const feedVersion = async () => count('select version as n from order_feed');
  const stateOf = async (id: string) =>
    (
      await conn.client.query(
        `select status, received_at is not null as received, accepted_at is not null as accepted,
                close_reason, (select count(*)::int from order_events e where e.order_id = o.id) as events
           from orders o where id = $1`,
        [id],
      )
    ).rows[0];

  it('moves an order, stamps the stage, logs the event and bumps the feed in one go', async () => {
    const id = await placedOrderId();
    const before = await feedVersion();
    expect(await move(id, 'received')).toEqual({ from: 'awaiting_payment', to: 'received' });
    expect(await stateOf(id)).toMatchObject({ status: 'received', received: true, events: 2 });
    expect(await feedVersion()).toBe(before + 1);
  });

  it('records the staff member who moved it', async () => {
    const id = await placedOrderId();
    const { rows } = await conn.client.query(
      `insert into staff_users (name, email, role) values ('Chef', $1, 'chef') returning id`,
      [`chef-${randomUUID()}@esweet.test`],
    );
    const chef: OrderActor = { kind: 'staff', staffId: rows[0].id, role: 'chef' };
    await move(id, 'received');
    await move(id, 'preparing', chef);
    const event = await conn.client.query(
      `select actor_kind, actor_id, actor_role from order_events where order_id = $1 and to_status = 'preparing'`,
      [id],
    );
    expect(event.rows[0]).toEqual({
      actor_kind: 'staff',
      actor_id: rows[0].id,
      actor_role: 'chef',
    });
    expect(await stateOf(id)).toMatchObject({ accepted: true });
  });

  it('refuses a move that is not in the table and changes nothing', async () => {
    const id = await placedOrderId();
    const before = await feedVersion();
    await expect(move(id, 'preparing')).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(await stateOf(id)).toMatchObject({ status: 'awaiting_payment', events: 1 });
    expect(await feedVersion()).toBe(before);
  });

  it('refuses when the order is not in the status the caller expected, and changes nothing', async () => {
    const id = await placedOrderId();
    await move(id, 'received');
    const before = await feedVersion();
    // received → preparing is in the table, but this caller's screen still showed it unpaid.
    await expect(
      withTx(conn.db, (tx) =>
        transition(tx, id, 'preparing', SYSTEM, { from: 'awaiting_payment' }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(await stateOf(id)).toMatchObject({ status: 'received', events: 2 });
    expect(await feedVersion()).toBe(before);
    expect(
      await withTx(conn.db, (tx) => transition(tx, id, 'preparing', SYSTEM, { from: 'received' })),
    ).toEqual({ from: 'received', to: 'preparing' });
  });

  it('cancels an unpaid order (as when its customer deletes their account)', async () => {
    const id = await placedOrderId();
    await move(id, 'cancelled', SYSTEM, 'Account deleted');
    expect(await stateOf(id)).toMatchObject({ status: 'cancelled', received: false });
  });

  it('never moves an order out of a terminal status', async () => {
    const id = await placedOrderId();
    await move(id, 'expired');
    for (const to of ['received', 'cancelled', 'awaiting_payment'] as const) {
      await expect(move(id, to, SYSTEM, 'late')).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
    }
    expect(await stateOf(id)).toMatchObject({ status: 'expired' });
  });

  it('does not send a pickup order out for delivery', async () => {
    const id = await placedOrderId({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: ID.suya, quantity: 1 }],
    });
    await move(id, 'received');
    await move(id, 'preparing');
    await move(id, 'ready');
    await expect(move(id, 'out_for_delivery')).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
    await move(id, 'completed');
    expect(await stateOf(id)).toMatchObject({ status: 'completed' });
  });

  it('needs a reason to cancel or reject, and stores it', async () => {
    const id = await placedOrderId();
    await move(id, 'received');
    await expect(move(id, 'rejected')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'reason',
    });
    await move(id, 'rejected', SYSTEM, 'Out of gas');
    expect(await stateOf(id)).toMatchObject({ status: 'rejected', close_reason: 'Out of gas' });
  });

  it('keeps a reason given on a move that does not close the order out of close_reason', async () => {
    const id = await placedOrderId();
    await move(id, 'received', SYSTEM, 'Paid by transfer');
    await move(id, 'preparing', SYSTEM, 'Started early');
    expect(await stateOf(id)).toMatchObject({ status: 'preparing', close_reason: null });
    const reasons = await conn.client.query(
      'select reason from order_events where order_id = $1 and reason is not null',
      [id],
    );
    expect(reasons.rows).toEqual([]);
  });

  it('moves an order once when two staff tap at the same moment', async () => {
    const id = await placedOrderId();
    await move(id, 'received');
    const results = await Promise.allSettled([
      move(id, 'preparing', SYSTEM, undefined, conn.db),
      move(id, 'preparing', SYSTEM, undefined, other.db),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(await stateOf(id)).toMatchObject({ status: 'preparing', events: 3 });
  });

  it('rolls the move back with the rest of the caller’s transaction', async () => {
    const id = await placedOrderId();
    await expect(
      withTx(conn.db, async (tx) => {
        await transition(tx, id, 'received', SYSTEM);
        throw new Error('payment record failed');
      }),
    ).rejects.toThrow('payment record failed');
    expect(await stateOf(id)).toMatchObject({
      status: 'awaiting_payment',
      received: false,
      events: 1,
    });
  });

  describe('the call-out number', () => {
    const numberOf = async (id: string) =>
      (await conn.client.query('select daily_number from orders where id = $1', [id])).rows[0]
        .daily_number;

    it('is given when an order is paid: 1, 2, 3… in the order they reach the kitchen', async () => {
      const first = await placedOrderId();
      const second = await placedOrderId();
      const unpaid = await placedOrderId();
      await move(second, 'received');
      await move(first, 'received');
      expect([await numberOf(second), await numberOf(first), await numberOf(unpaid)]).toEqual([
        1,
        2,
        null,
      ]);
    });

    it('shows on the customer’s order once paid, and is null before', async () => {
      const who = await completeCustomer();
      const placed = (await (await placeOrder(who.cookie, deliveryBody)).json()) as Order;
      expect(placed.callNumber).toBeNull();
      await move(await orderIdOf(placed.code), 'received');
      const res = await client.call('GET', `/orders/${placed.code}`, { cookie: who.cookie });
      expect(await res.json()).toMatchObject({ callNumber: 1, status: 'received' });
      const list = await client.call('GET', '/me/orders', { cookie: who.cookie });
      expect(await list.json()).toMatchObject({ orders: [{ code: placed.code, callNumber: 1 }] });
    });

    it('starts again at 1 each day in Lagos', async () => {
      await conn.client.query(
        `insert into order_day_numbers (day, last_number)
         values ((now() at time zone 'Africa/Lagos')::date - 1, 57)`,
      );
      const id = await placedOrderId();
      await move(id, 'received');
      expect(await numberOf(id)).toBe(1);
    });

    it('never gives two orders paid at the same moment the same number', async () => {
      const a = await placedOrderId();
      const b = await placedOrderId();
      await Promise.all([
        move(a, 'received', SYSTEM, undefined, conn.db),
        move(b, 'received', SYSTEM, undefined, other.db),
      ]);
      expect([await numberOf(a), await numberOf(b)].sort()).toEqual([1, 2]);
    });

    it('is not used up by a payment that rolls back', async () => {
      const a = await placedOrderId();
      await expect(
        withTx(conn.db, async (tx) => {
          await transition(tx, a, 'received', SYSTEM);
          throw new Error('payment record failed');
        }),
      ).rejects.toThrow();
      const b = await placedOrderId();
      await move(b, 'received');
      expect([await numberOf(a), await numberOf(b)]).toEqual([null, 1]);
    });
  });

  it('keeps order_events append-only', async () => {
    const id = await placedOrderId();
    await expect(
      conn.client.query(`update order_events set to_status = 'completed' where order_id = $1`, [
        id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      conn.client.query('delete from order_events where order_id = $1', [id]),
    ).rejects.toThrow(/append-only/);
  });
});

describe('cleanUpIdempotencyKeys', () => {
  it('forgets keys older than 24 hours, after which the key places a new order', async () => {
    const who = await completeCustomer();
    const key = randomUUID();
    const first = (await (await placeOrder(who.cookie, deliveryBody, key)).json()) as Order;
    await conn.client.query(`update idempotency_keys set created_at = now() - interval '25 hours'`);
    expect(await cleanUpIdempotencyKeys(conn.db)).toBe(1);
    expect(await cleanUpIdempotencyKeys(conn.db)).toBe(0);

    const again = await placeOrder(who.cookie, deliveryBody, key);
    expect(again.status).toBe(201);
    expect(((await again.json()) as Order).code).not.toBe(first.code);
  });

  it('keeps keys younger than 24 hours', async () => {
    const who = await completeCustomer();
    await placeOrder(who.cookie, deliveryBody);
    expect(await cleanUpIdempotencyKeys(conn.db)).toBe(0);
  });
});
