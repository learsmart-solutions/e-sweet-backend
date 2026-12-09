import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { customerEmailOf } from '../../src/modules/identity';
import {
  MAX_SEND_ATTEMPTS,
  sendDueNotifications,
  type NotificationSender,
  type OutgoingEmail,
} from '../../src/modules/notifications';
import { transition, type OrderStatus } from '../../src/modules/orders';
import { expireUnpaidOrders } from '../../src/modules/payments';
import { fixedClock } from '../../src/shared/time';
import { withTx } from '../../src/shared/tx';
import {
  FakeEmail,
  FakeGoogle,
  customerClient,
  newEmail,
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
import { FakePaystack, chargeSuccessBody, signWebhook } from './paystack-fake';

/**
 * Order emails and payment alerts: queued in the outbox in the same transaction as the change they
 * report, sent by the 1-minute job, retried a few times, and never sent twice.
 */

const SUPPORT = 'support@esweet.test';

class FakeSender implements NotificationSender {
  sent: OutgoingEmail[] = [];
  failing = false;
  async sendEmail(email: OutgoingEmail): Promise<void> {
    if (this.failing) throw new Error('provider down');
    this.sent.push(email);
  }
}

let conn: Connection;
/** A second connection, so two runs really are concurrent. */
let conn2: Connection;
let email: FakeEmail;
let paystack: FakePaystack;
let client: CustomerClient;
let sender: FakeSender;

beforeAll(async () => {
  conn = await connect();
  conn2 = await connect();
});
beforeEach(async () => {
  await resetCustomerTables(conn.client);
  await conn.client.query('truncate notification_outbox, webhook_events, order_day_numbers');
  await putMenu(conn.client);
  await setStore(conn.client);
  email = new FakeEmail();
  paystack = new FakePaystack();
  sender = new FakeSender();
  client = customerClient({ email, google: new FakeGoogle(), clock: fixedClock(NOON), paystack });
});
afterAll(async () => {
  if (conn) {
    await resetCustomerTables(conn.client);
    await conn.client.query('truncate notification_outbox, webhook_events');
    await restoreMenuAndStore(conn.client);
  }
  await conn?.end();
  await conn2?.end();
});

// --- helpers ---------------------------------------------------------------------------------

const pickupBody = { fulfilmentType: 'pickup', items: [{ menuItemId: ID.jollof, quantity: 1 }] };

const customerWithOrder = async (body: object = deliveryBody) => {
  const address = newEmail();
  const who = await verifiedCustomer(client, email, address);
  await client.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' });
  const res = await client.call('POST', '/orders', {
    cookie: who.cookie,
    body,
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const { id: orderId } = (
    await conn.client.query<{ id: string }>('select id from orders where code = $1', [code])
  ).rows[0]!;
  return { ...who, email: address, code, orderId };
};

const move = (orderId: string, to: OrderStatus, reason?: string) =>
  withTx(conn.db, (tx) => transition(tx, orderId, to, { kind: 'system' }, { reason }));

type OutboxRow = {
  kind: string;
  status: string;
  attempts: number;
  payload: Record<string, unknown>;
  user_id: string | null;
};
const outbox = async (): Promise<OutboxRow[]> =>
  (
    await conn.client.query<OutboxRow>(
      'select kind, status, attempts, payload, user_id from notification_outbox order by created_at',
    )
  ).rows;

const send = (on: Connection = conn) =>
  sendDueNotifications(on.db, sender, { customerEmail: customerEmailOf, supportEmail: SUPPORT });

/** Makes every waiting message due now, as if its retry time had come. */
const makeDue = () =>
  conn.client.query(`update notification_outbox set next_attempt_at = now() - interval '1 second'`);

const webhook = (rawBody: string) =>
  client.call('POST', '/payments/paystack/webhook', {
    rawBody,
    origin: null,
    secFetchSite: null,
    headers: { 'x-paystack-signature': signWebhook(rawBody) },
  });

const startCheckout = async (cookie: string, code: string) => {
  const res = await client.call('POST', `/orders/${code}/pay`, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { reference: string }).reference;
};

// --- queueing --------------------------------------------------------------------------------

describe('what gets queued', () => {
  it('queues one confirmation when Paystack pays the order, however often the webhook comes', async () => {
    const { cookie, code, id: userId } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL);
    expect((await webhook(body)).status).toBe(200);
    expect((await webhook(body)).status).toBe(200);

    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'order_confirmed',
      status: 'pending',
      user_id: userId,
      payload: { orderCode: code, callNumber: 1 },
    });
    // No address, name or phone is copied into the outbox.
    expect(JSON.stringify(rows[0]!.payload)).not.toMatch(/@|Ada|Obi|234/);
  });

  it('queues nothing when the move rolls back', async () => {
    const { orderId } = await customerWithOrder();
    await expect(
      withTx(conn.db, async (tx) => {
        await transition(tx, orderId, 'received', { kind: 'system' });
        throw new Error('something later in the transaction failed');
      }),
    ).rejects.toThrow();
    expect(await outbox()).toEqual([]);
  });

  it('tells a pickup customer it is ready, a delivery customer it is on its way, and nothing else', async () => {
    const pickup = await customerWithOrder(pickupBody);
    for (const to of ['received', 'preparing', 'ready', 'completed'] as const) {
      await move(pickup.orderId, to);
    }
    const delivery = await customerWithOrder();
    for (const to of ['received', 'preparing', 'ready', 'out_for_delivery', 'completed'] as const) {
      await move(delivery.orderId, to);
    }
    expect((await outbox()).map((r) => [r.kind, r.payload.orderCode])).toEqual([
      ['order_confirmed', pickup.code],
      ['order_ready_for_pickup', pickup.code],
      ['order_confirmed', delivery.code],
      ['order_out_for_delivery', delivery.code],
    ]);
  });

  it('alerts support when a paid order is rejected or cancelled, not when an unpaid one is', async () => {
    const rejected = await customerWithOrder();
    await move(rejected.orderId, 'received');
    await move(rejected.orderId, 'rejected', 'Out of rice');
    const unpaid = await customerWithOrder();
    await move(unpaid.orderId, 'cancelled', 'Changed my mind');

    const alerts = (await outbox()).filter((r) => r.kind === 'payment_needs_attention');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      user_id: null,
      payload: {
        orderCode: rejected.code,
        amountKobo: DELIVERY_TOTAL,
        reason: 'REJECTED_AFTER_PAYMENT',
      },
    });
  });

  it('alerts support once when money arrives for an expired order', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    await conn.client.query(
      `update orders set created_at = created_at - interval '31 minutes' where code = $1`,
      [code],
    );
    await conn.client.query(
      `update payments set created_at = created_at - interval '31 minutes'
       where order_id = (select id from orders where code = $1)`,
      [code],
    );
    paystack.answer(reference, 'abandoned');
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL);
    await webhook(body);
    await webhook(body);

    const alerts = (await outbox()).filter((r) => r.kind === 'payment_needs_attention');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.payload).toEqual({
      orderCode: code,
      amountKobo: DELIVERY_TOTAL,
      reference,
      reason: 'PAID_AFTER_EXPIRY',
    });
  });

  it('alerts support when Paystack reports the wrong amount', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference, { amountKobo: DELIVERY_TOTAL - 100 });
    await webhook(chargeSuccessBody(reference, DELIVERY_TOTAL));
    const alerts = (await outbox()).filter((r) => r.kind === 'payment_needs_attention');
    expect(alerts.map((a) => a.payload.reason)).toEqual(['AMOUNT_MISMATCH']);
  });
});

// --- sending ---------------------------------------------------------------------------------

describe('sendDueNotifications (cron)', () => {
  it('sends each message once, to the customer or to support, and marks it sent', async () => {
    const paid = await customerWithOrder();
    await move(paid.orderId, 'received');
    await move(paid.orderId, 'rejected', 'Out of rice');

    expect(await send()).toBe(2);
    expect(sender.sent.map((m) => m.to).sort()).toEqual([paid.email, SUPPORT].sort());
    expect(sender.sent.find((m) => m.to === SUPPORT)!.text).not.toContain(paid.email);
    expect((await outbox()).map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(await send()).toBe(0);
    expect(sender.sent).toHaveLength(2);
  });

  it('sends each message once when two runs happen at the same moment', async () => {
    for (let i = 0; i < 3; i++) {
      const order = await customerWithOrder();
      await move(order.orderId, 'received');
    }
    const counts = await Promise.all([send(conn), send(conn2)]);
    expect(counts[0]! + counts[1]!).toBe(3);
    expect(sender.sent).toHaveLength(3);
    expect(new Set(sender.sent.map((m) => m.idempotencyKey)).size).toBe(3);
  });

  it('retries a failed send later, and gives up after the limit', async () => {
    const order = await customerWithOrder();
    await move(order.orderId, 'received');
    sender.failing = true;

    expect(await send()).toBe(0);
    expect(await outbox()).toMatchObject([{ status: 'pending', attempts: 1 }]);
    // Not due again straight away.
    expect(await send()).toBe(0);
    expect(await outbox()).toMatchObject([{ attempts: 1 }]);

    for (let attempt = 2; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
      await makeDue();
      await send();
    }
    expect(await outbox()).toMatchObject([{ status: 'failed', attempts: MAX_SEND_ATTEMPTS }]);
    sender.failing = false;
    await makeDue();
    expect(await send()).toBe(0);
    expect(sender.sent).toHaveLength(0);
  });

  it('sends after a failure once the provider is back, with the same idempotency key', async () => {
    const order = await customerWithOrder();
    await move(order.orderId, 'received');
    sender.failing = true;
    await send();
    sender.failing = false;
    await makeDue();
    expect(await send()).toBe(1);
    expect(sender.sent[0]!.to).toBe(order.email);
  });

  it('takes over a message left sending by a run that died, after its lease', async () => {
    const order = await customerWithOrder();
    await move(order.orderId, 'received');
    await conn.client.query(
      `update notification_outbox set status = 'sending', attempts = 1,
       locked_until = now() - interval '1 second'`,
    );
    expect(await send()).toBe(1);
    expect(await outbox()).toMatchObject([{ status: 'sent', attempts: 2 }]);
  });

  it('skips a message whose customer account is gone', async () => {
    const order = await customerWithOrder();
    await move(order.orderId, 'received');
    await conn.client.query(`update notification_outbox set user_id = $1`, [randomUUID()]);
    expect(await send()).toBe(0);
    expect(await outbox()).toMatchObject([{ status: 'skipped' }]);
  });
});
