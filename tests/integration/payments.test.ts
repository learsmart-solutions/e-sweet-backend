import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expireUnpaidOrders, retryWebhookEvents } from '../../src/modules/payments';
import { fixedClock } from '../../src/shared/time';
import {
  FakeEmail,
  FakeGoogle,
  ORIGIN,
  customerClient,
  errorOf,
  newEmail,
  resetCustomerTables,
  verifiedCustomer,
  type CustomerClient,
} from './customer-app';
import { connect, type Connection } from './harness';
import {
  DELIVERY_TOTAL,
  NOON,
  deliveryBody,
  putMenu,
  restoreMenuAndStore,
  setStore,
} from './order-fixtures';
import { FakePaystack, chargeSuccessBody, signWebhook } from './paystack-fake';

/**
 * Paystack payments (docs/research/paystack.md): pay starts a checkout, the webhook (signature on
 * the raw body, then Verify) moves the order to received, the return page checks with Verify, and
 * the sweeper expires unpaid orders after 30 minutes. Paystack is a fake; the database is real.
 */

let conn: Connection;
let email: FakeEmail;
let paystack: FakePaystack;
let client: CustomerClient;

beforeAll(async () => {
  conn = await connect();
});
beforeEach(async () => {
  // Orders and payments go with the customers (truncate … cascade).
  await resetCustomerTables(conn.client);
  await conn.client.query('truncate webhook_events, order_day_numbers');
  await putMenu(conn.client);
  await setStore(conn.client);
  email = new FakeEmail();
  paystack = new FakePaystack();
  client = customerClient({
    email,
    google: new FakeGoogle(),
    clock: fixedClock(NOON),
    paystack,
  });
});
afterAll(async () => {
  if (conn) {
    await resetCustomerTables(conn.client);
    await conn.client.query('truncate webhook_events');
    await restoreMenuAndStore(conn.client);
  }
  await conn?.end();
});

// --- helpers ---------------------------------------------------------------------------------

/** A signed-in customer with a complete profile and one order awaiting payment. */
const customerWithOrder = async (c: CustomerClient = client) => {
  const address = newEmail();
  const who = await verifiedCustomer(c, email, address);
  expect(
    (await c.updateMe(who.cookie, { firstName: 'Ada', lastName: 'Obi', phone: '08031234567' }))
      .status,
  ).toBe(200);
  const res = await c.call('POST', '/orders', {
    cookie: who.cookie,
    body: deliveryBody,
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  return { ...who, email: address, code };
};

type PayBody = { authorizationUrl: string; reference: string };

const pay = (cookie: string, code: string, options: { origin?: string | null } = {}) =>
  client.call('POST', `/orders/${code}/pay`, { cookie, ...options });

/** Pays-in: starts a checkout and returns its reference. */
const startCheckout = async (cookie: string, code: string): Promise<string> => {
  const res = await pay(cookie, code);
  expect(res.status).toBe(200);
  return ((await res.json()) as PayBody).reference;
};

const paymentStatus = (cookie: string, code: string) =>
  client.call('GET', `/orders/${code}/payment`, { cookie });

/** Sends a webhook the way Paystack does: no Origin, no cookie, signature over the exact bytes. */
const webhook = (rawBody: string, signature: string | null = signWebhook(rawBody)) =>
  client.call('POST', '/payments/paystack/webhook', {
    rawBody,
    origin: null,
    secFetchSite: null,
    ip: '52.31.139.75',
    headers: signature === null ? {} : { 'x-paystack-signature': signature },
  });

const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
  (await conn.client.query(sql, params)).rows[0] as T;
const count = async (sql: string, params: unknown[] = []) =>
  Number((await one<{ n: string }>(sql, params)).n);

const orderStatus = async (code: string) =>
  (await one<{ status: string }>('select status from orders where code = $1', [code])).status;

/** Rows in order_events moving this order to the status: one per real move. */
const movesTo = (code: string, status: string) =>
  count(
    `select count(*) as n from order_events e join orders o on o.id = e.order_id
     where o.code = $1 and e.to_status = $2`,
    [code, status],
  );

type PaymentRow = {
  reference: string;
  status: string;
  amount_kobo: string;
  checkout_url: string | null;
  channel: string | null;
  paid_at: Date | null;
};
const paymentsOf = async (code: string): Promise<PaymentRow[]> =>
  (
    await conn.client.query<PaymentRow>(
      `select p.reference, p.status, p.amount_kobo, p.checkout_url, p.channel, p.paid_at
       from payments p join orders o on o.id = p.order_id
       where o.code = $1 order by p.created_at`,
      [code],
    )
  ).rows;

type EventRow = { processed_at: Date | null; last_error_code: string | null; attempts: number };
const eventFor = (reference: string) =>
  one<EventRow | undefined>(
    'select processed_at, last_error_code, attempts from webhook_events where resource_ref = $1',
    [reference],
  );

/** As if the order, and any checkout already started for it, were this many minutes older. */
const ageOrder = async (code: string, minutes: number) => {
  await conn.client.query(
    `update orders set created_at = created_at - make_interval(mins => $2) where code = $1`,
    [code, minutes],
  );
  await ageCheckout(code, minutes);
};

/** As if the order's checkout had been started this many minutes earlier. */
const ageCheckout = (code: string, minutes: number) =>
  conn.client.query(
    `update payments set created_at = created_at - make_interval(mins => $2)
     where order_id = (select id from orders where code = $1)`,
    [code, minutes],
  );

// --- POST /api/orders/{code}/pay ---------------------------------------------------------------

describe('POST /api/orders/{code}/pay', () => {
  it('needs a session and one of our origins, and answers 404 for another customer’s order', async () => {
    const { cookie, code } = await customerWithOrder();
    const stranger = await customerWithOrder();
    expect((await client.call('POST', `/orders/${code}/pay`)).status).toBe(401);
    expect((await pay(cookie, code, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await pay(stranger.cookie, code)).status).toBe(404);
    // The same rules on the return-page check.
    expect((await client.call('GET', `/orders/${code}/payment`)).status).toBe(401);
    expect((await paymentStatus(stranger.cookie, code)).status).toBe(404);
    expect(paystack.initialized).toHaveLength(0);
  });

  it('saves the attempt, starts a Paystack checkout for the server’s total and returns its URL', async () => {
    const who = await customerWithOrder();
    const res = await pay(who.cookie, who.code);
    expect(res.status).toBe(200);
    const body = (await res.json()) as PayBody;

    expect(paystack.initialized).toHaveLength(1);
    const sent = paystack.initialized[0]!;
    expect(sent).toMatchObject({
      email: who.email,
      amountKobo: DELIVERY_TOTAL,
      reference: body.reference,
      metadata: { orderCode: who.code },
    });
    expect(sent.reference).toMatch(/^[A-Za-z0-9-]{8,100}$/);
    // Paystack sends the customer back to the site they paid from.
    expect(new URL(sent.callbackUrl).origin).toBe(ORIGIN);
    expect(sent.callbackUrl).toContain(who.code);
    expect(body.authorizationUrl).toBe(`https://checkout.paystack.test/${body.reference}`);

    expect(await paymentsOf(who.code)).toMatchObject([
      {
        reference: body.reference,
        status: 'pending',
        amount_kobo: String(DELIVERY_TOTAL),
        checkout_url: body.authorizationUrl,
      },
    ]);
    expect(await orderStatus(who.code)).toBe('awaiting_payment');
  });

  it('gives a second tap the same checkout instead of starting another', async () => {
    const { cookie, code } = await customerWithOrder();
    const first = (await (await pay(cookie, code)).json()) as PayBody;
    const again = await pay(cookie, code);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(first);
    expect(paystack.initialized).toHaveLength(1);
    expect(await paymentsOf(code)).toHaveLength(1);
  });

  it('starts one checkout for two taps at the same moment', async () => {
    const { cookie, code } = await customerWithOrder();
    const results = await Promise.all([pay(cookie, code), pay(cookie, code)]);
    const ok = results.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const res of results.filter((r) => r.status !== 200)) {
      expect(res.status).toBe(409);
      expect((await errorOf(res)).code).toBe('PAYMENT_IN_PROGRESS');
    }
    expect(paystack.initialized).toHaveLength(1);
    expect(await paymentsOf(code)).toHaveLength(1);
  });

  it('answers 503 when Paystack is down, and the next tap starts a fresh checkout', async () => {
    const { cookie, code } = await customerWithOrder();
    paystack.failNextInitialize = true;
    const down = await pay(cookie, code);
    expect(down.status).toBe(503);
    expect((await errorOf(down)).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(await count(`select count(*) as n from payments where status = 'pending'`)).toBe(0);

    const retry = await pay(cookie, code);
    expect(retry.status).toBe(200);
    const rows = await paymentsOf(code);
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(rows.at(-1)!.reference).toBe(((await retry.json()) as PayBody).reference);
  });

  it('replaces an attempt left without a checkout by a crash, after checking it was not paid', async () => {
    const { cookie, code } = await customerWithOrder();
    // Saved, then the Worker died before Initialize answered: no URL, two minutes old.
    await conn.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, created_at)
       select id, 'paystack', 'ESP-crashed-attempt', 'pending', total_kobo, now() - interval '2 minutes'
       from orders where code = $1`,
      [code],
    );
    const res = await pay(cookie, code);
    expect(res.status).toBe(200);
    expect(paystack.verified).toContain('ESP-crashed-attempt');
    const rows = await paymentsOf(code);
    expect(rows.find((r) => r.reference === 'ESP-crashed-attempt')!.status).toBe('abandoned');
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1);
  });

  it('records the payment instead when that crashed attempt was in fact paid', async () => {
    const { cookie, code } = await customerWithOrder();
    await conn.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, created_at)
       select id, 'paystack', 'ESP-paid-attempt', 'pending', total_kobo, now() - interval '2 minutes'
       from orders where code = $1`,
      [code],
    );
    paystack.pay('ESP-paid-attempt', { amountKobo: DELIVERY_TOTAL });
    const res = await pay(cookie, code);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('ORDER_NOT_PAYABLE');
    expect(await orderStatus(code)).toBe('received');
    expect(paystack.initialized).toHaveLength(0);
  });

  it('refuses an order that is no longer awaiting payment', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    expect((await webhook(chargeSuccessBody(reference, DELIVERY_TOTAL))).status).toBe(200);

    const res = await pay(cookie, code);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('ORDER_NOT_PAYABLE');
    expect(paystack.initialized).toHaveLength(1);
  });

  it('still pays the order when the webhook arrives before Initialize has answered', async () => {
    const { cookie, code } = await customerWithOrder();
    paystack.beforeInitializeAnswers = async (request) => {
      paystack.pay(request.reference);
      const res = await webhook(chargeSuccessBody(request.reference, request.amountKobo));
      expect(res.status).toBe(200);
    };
    const res = await pay(cookie, code);
    expect(res.status).toBe(200);
    expect(await orderStatus(code)).toBe('received');
    expect(await movesTo(code, 'received')).toBe(1);
    const rows = await paymentsOf(code);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'succeeded', channel: 'card' });
  });
});

// --- POST /api/payments/paystack/webhook -------------------------------------------------------

describe('POST /api/payments/paystack/webhook', () => {
  it('pays the order: signature checked, Verify asked, order received with a call-out number', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);

    // The body claims 1 kobo: only Verify's amount counts.
    const res = await webhook(chargeSuccessBody(reference, 1));
    expect(res.status).toBe(200);
    expect(paystack.verified).toEqual([reference]);
    expect(await orderStatus(code)).toBe('received');
    expect(await movesTo(code, 'received')).toBe(1);
    const order = await one<{ daily_number: number | null }>(
      'select daily_number from orders where code = $1',
      [code],
    );
    expect(order.daily_number).toBe(1);
    expect(await paymentsOf(code)).toMatchObject([{ status: 'succeeded', channel: 'card' }]);
    expect((await paymentsOf(code))[0]!.paid_at).not.toBeNull();
    expect(await eventFor(reference)).toMatchObject({ last_error_code: null });
    expect((await eventFor(reference))!.processed_at).not.toBeNull();
  });

  it('refuses a bad signature: 401, nothing stored, Paystack not asked', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL);

    for (const signature of [
      signWebhook(body, 'sk_test_not_our_key_000000000000000'),
      '0'.repeat(128),
      'not-a-signature',
    ]) {
      expect((await webhook(body, signature)).status).toBe(401);
    }
    // Same JSON, other bytes: checked on the raw body, never on re-encoded JSON.
    expect(
      (await webhook(JSON.stringify(JSON.parse(body), null, 2), signWebhook(body))).status,
    ).toBe(401);
    expect((await webhook(body, null)).status).toBe(401);
    expect(await count('select count(*) as n from webhook_events')).toBe(0);
    expect(paystack.verified).toHaveLength(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  // Webhook settled by what Verify reports. The Paystack fee is paid by the customer (Ola,
  // 8 Dec 2026): Paystack charges our total plus its fee, reports the gross as amount and our
  // total as requested_amount; with no requested_amount only an exact charge pays.
  const T = DELIVERY_TOTAL;
  it.each([
    {
      why: 'less than the total charged',
      verify: { amountKobo: T - 100 },
      error: 'AMOUNT_MISMATCH',
    },
    {
      why: 'asked for something other than the total, whatever was charged',
      verify: { amountKobo: T + 50_000, requestedAmountKobo: T - 100 },
      error: 'AMOUNT_MISMATCH',
    },
    {
      why: 'charged less than the total, even if the total was asked for',
      verify: { amountKobo: T - 1, requestedAmountKobo: T },
      error: 'AMOUNT_MISMATCH',
    },
    {
      why: 'a fee on top with no requested_amount (cannot be told apart)',
      verify: { amountKobo: T + 21_250, requestedAmountKobo: null },
      error: 'AMOUNT_MISMATCH',
    },
    { why: 'another currency', verify: { currency: 'USD' }, error: 'CURRENCY_MISMATCH' },
  ])('does not pay when Verify reports $why', async ({ verify, error }) => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference, verify);
    expect((await webhook(chargeSuccessBody(reference, T))).status).toBe(200);
    expect(await orderStatus(code)).toBe('awaiting_payment');
    expect(await paymentsOf(code)).toMatchObject([{ status: 'pending' }]);
    expect(await eventFor(reference)).toMatchObject({ last_error_code: error });
  });

  it('does not pay when Verify says the charge did not succeed', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.answer(reference, 'failed');
    expect((await webhook(chargeSuccessBody(reference, T))).status).toBe(200);
    expect(await orderStatus(code)).toBe('awaiting_payment');
    expect(await eventFor(reference)).toMatchObject({ last_error_code: 'NOT_SUCCESSFUL' });
  });

  it.each([
    { why: 'the fee on top of the total', charged: T + 21_250, requested: T, fee: 21_250 },
    { why: 'exactly the total, without requested_amount', charged: T, requested: null, fee: 0 },
  ])('pays the order when the customer paid $why', async ({ charged, requested, fee }) => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference, { amountKobo: charged, requestedAmountKobo: requested, feesKobo: fee });
    expect((await webhook(chargeSuccessBody(reference, charged))).status).toBe(200);
    expect(await orderStatus(code)).toBe('received');
    // The payment keeps the server's total; the fee is recorded on its own.
    const row = await one<{ amount_kobo: string; fees_kobo: string }>(
      `select p.amount_kobo, p.fees_kobo from payments p join orders o on o.id = p.order_id
       where o.code = $1`,
      [code],
    );
    expect(row).toEqual({ amount_kobo: String(T), fees_kobo: String(fee) });
  });

  it('answers 200 for an unknown reference, records it and pays nothing', async () => {
    const { code } = await customerWithOrder();
    const res = await webhook(chargeSuccessBody('ESP-nobody-knows-this', DELIVERY_TOTAL));
    expect(res.status).toBe(200);
    expect(paystack.verified).toHaveLength(0);
    expect(await eventFor('ESP-nobody-knows-this')).toMatchObject({
      last_error_code: 'UNKNOWN_REFERENCE',
    });
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  it('is safe to receive twice: one event, one move to received, one Verify', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL);

    expect((await webhook(body)).status).toBe(200);
    expect((await webhook(body)).status).toBe(200);
    expect(await count('select count(*) as n from webhook_events')).toBe(1);
    expect(await movesTo(code, 'received')).toBe(1);
    expect(paystack.verified).toHaveLength(1);
  });

  it('is safe to receive twice at the same moment', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL);

    const results = await Promise.all([webhook(body), webhook(body), webhook(body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await count('select count(*) as n from webhook_events')).toBe(1);
    expect(await movesTo(code, 'received')).toBe(1);
    expect(await paymentsOf(code)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('acknowledges a signed charge.success it cannot read (200), storing and paying nothing', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    for (const body of [
      chargeSuccessBody('a reference in another format!', DELIVERY_TOTAL),
      JSON.stringify({ event: 'charge.success', data: {} }),
      'not json',
    ]) {
      expect((await webhook(body)).status).toBe(200);
    }
    expect(await count('select count(*) as n from webhook_events')).toBe(0);
    expect(paystack.verified).toHaveLength(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  it('ignores other events (200, no change)', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    const body = chargeSuccessBody(reference, DELIVERY_TOTAL, { event: 'transfer.success' });
    expect((await webhook(body)).status).toBe(200);
    expect(paystack.verified).toHaveLength(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  it('keeps an expired order expired when its payment arrives late, and flags the payment', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    await ageOrder(code, 31);
    paystack.answer(reference, 'abandoned');
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('expired');

    paystack.pay(reference);
    const res = await webhook(chargeSuccessBody(reference, DELIVERY_TOTAL));
    expect(res.status).toBe(200);
    expect(await orderStatus(code)).toBe('expired');
    expect(await movesTo(code, 'received')).toBe(0);
    // The money arrived: recorded, and flagged so the owner refunds it in the dashboard.
    expect(await paymentsOf(code)).toMatchObject([{ status: 'succeeded' }]);
    expect(await eventFor(reference)).toMatchObject({ last_error_code: 'PAID_AFTER_EXPIRY' });
  });

  it('leaves the event for the sweeper when Verify is down, and the sweeper pays the order', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    paystack.verifyDown = true;

    // Still 200: the event is stored, so Paystack need not resend it.
    expect((await webhook(chargeSuccessBody(reference, DELIVERY_TOTAL))).status).toBe(200);
    expect(await orderStatus(code)).toBe('awaiting_payment');
    const stored = await eventFor(reference);
    expect(stored).toMatchObject({ processed_at: null, attempts: 1 });

    paystack.verifyDown = false;
    expect(await retryWebhookEvents(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('received');
    expect((await eventFor(reference))!.processed_at).not.toBeNull();
    // Nothing left to retry.
    expect(await retryWebhookEvents(conn.db, paystack)).toBe(0);
    expect(await movesTo(code, 'received')).toBe(1);
  });
});

// --- GET /api/orders/{code}/payment (the customer is back from Paystack) -----------------------

describe('GET /api/orders/{code}/payment', () => {
  it('pays the order from Verify when the customer is back before the webhook', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);

    const res = await paymentStatus(cookie, code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orderStatus: 'received', paymentStatus: 'succeeded' });
    expect(paystack.verified).toEqual([reference]);
    expect(await movesTo(code, 'received')).toBe(1);
  });

  it('reports a checkout not yet paid without changing anything', async () => {
    const { cookie, code } = await customerWithOrder();
    await startCheckout(cookie, code);
    const res = await paymentStatus(cookie, code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orderStatus: 'awaiting_payment', paymentStatus: 'pending' });
  });

  it('does not ask Paystack when there is no checkout yet, or the order is already paid', async () => {
    const { cookie, code } = await customerWithOrder();
    expect(await (await paymentStatus(cookie, code)).json()).toEqual({
      orderStatus: 'awaiting_payment',
      paymentStatus: null,
    });
    expect(paystack.verified).toHaveLength(0);

    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    await webhook(chargeSuccessBody(reference, DELIVERY_TOTAL));
    const verifiedBefore = paystack.verified.length;
    expect(await (await paymentStatus(cookie, code)).json()).toEqual({
      orderStatus: 'received',
      paymentStatus: 'succeeded',
    });
    expect(paystack.verified).toHaveLength(verifiedBefore);
  });

  it('moves the order once when the webhook and the return page arrive together', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);

    const [hook, back] = await Promise.all([
      webhook(chargeSuccessBody(reference, DELIVERY_TOTAL)),
      paymentStatus(cookie, code),
    ]);
    expect(hook.status).toBe(200);
    expect(back.status).toBe(200);
    expect(await orderStatus(code)).toBe('received');
    expect(await movesTo(code, 'received')).toBe(1);
  });
});

// --- The sweeper ---------------------------------------------------------------------------------

describe('expireUnpaidOrders (cron)', () => {
  it('leaves orders younger than 30 minutes alone', async () => {
    const { code } = await customerWithOrder();
    await ageOrder(code, 29);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  it('expires an order never sent to checkout, without asking Paystack', async () => {
    const { code } = await customerWithOrder();
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('expired');
    expect(paystack.verified).toHaveLength(0);
  });

  it('asks Paystack first, and pays an order whose payment came in late', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(await orderStatus(code)).toBe('received');
    expect(await movesTo(code, 'expired')).toBe(0);
  });

  it('expires an unpaid checkout and marks the attempt abandoned', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.answer(reference, 'abandoned');
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('expired');
    expect(await paymentsOf(code)).toMatchObject([{ status: 'abandoned' }]);
  });

  it('counts the 30 minutes from the checkout, not from when the order was placed', async () => {
    const { cookie, code } = await customerWithOrder();
    await ageOrder(code, 25);
    const reference = await startCheckout(cookie, code);
    paystack.answer(reference, 'abandoned');
    await ageOrder(code, 10); // placed 35 minutes ago, checkout 10 minutes ago
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(paystack.verified).toHaveLength(0);
    await ageCheckout(code, 21); // checkout 31 minutes ago
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('expired');
  });

  it.each(['ongoing', 'pending', 'processing', 'queued'])(
    'does not expire a charge Paystack reports %s (transfer, USSD) until 2 hours after checkout',
    async (status) => {
      const { cookie, code } = await customerWithOrder();
      const reference = await startCheckout(cookie, code);
      paystack.answer(reference, status);
      await ageOrder(code, 31);
      expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
      expect(await orderStatus(code)).toBe('awaiting_payment');
      expect(await paymentsOf(code)).toMatchObject([{ status: 'pending' }]);

      await ageOrder(code, 90); // checkout 121 minutes ago
      expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
      expect(await orderStatus(code)).toBe('expired');
    },
  );

  it('pays an in-flight charge that succeeds before the cap instead of expiring it', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.answer(reference, 'ongoing');
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    paystack.pay(reference);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(await orderStatus(code)).toBe('received');
  });

  it('does not expire an order while Paystack cannot be asked', async () => {
    const { cookie, code } = await customerWithOrder();
    await startCheckout(cookie, code);
    paystack.verifyDown = true;
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
  });

  it('is safe to run twice', async () => {
    const { code } = await customerWithOrder();
    await ageOrder(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(await movesTo(code, 'expired')).toBe(1);
  });
});

// --- Checkout and expiry at the same moment ------------------------------------------------------

describe('checkout and expiry racing at the 30-minute mark', () => {
  // A second session that holds the order's row lock, and a third that watches for waiters
  // (pg_stat_activity is frozen inside a transaction, so the watcher stays outside one).
  let holder: Connection;
  let watcher: Connection;
  beforeAll(async () => {
    holder = await connect();
    watcher = await connect();
  });
  afterAll(async () => {
    await holder?.end();
    await watcher?.end();
  });

  /** Resolves once another session is waiting on a row lock. */
  const someoneWaitsOnALock = async () => {
    for (let tries = 0; tries < 300; tries++) {
      const waiting = await watcher.client.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (waiting.rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Nothing waited on the lock.');
  };

  it('does not expire an order whose checkout is saved while the sweeper is expiring it', async () => {
    const { code } = await customerWithOrder();
    await ageOrder(code, 31);

    // The customer's checkout transaction: it has the order and is saving the attempt.
    await holder.client.query('begin');
    await holder.client.query('select id from orders where code = $1 for update', [code]);
    await holder.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, checkout_url)
       select id, 'paystack', 'ESP-racing-checkout', 'pending', total_kobo, 'https://checkout.paystack.test/x'
       from orders where code = $1`,
      [code],
    );
    // The sweeper found no checkout (the insert isn't committed) and goes on to expire the order.
    const sweep = expireUnpaidOrders(conn.db, paystack);
    await someoneWaitsOnALock();
    await holder.client.query('commit');

    expect(await sweep).toBe(0);
    expect(await orderStatus(code)).toBe('awaiting_payment');
    expect(await paymentsOf(code)).toMatchObject([
      { reference: 'ESP-racing-checkout', status: 'pending' },
    ]);
    // The next run counts the 30 minutes from that checkout.
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
  });

  it('refuses a checkout once the sweeper has expired the order underneath it', async () => {
    const { cookie, code } = await customerWithOrder();

    // The sweeper's expiry transaction has the order.
    await holder.client.query('begin');
    await holder.client.query('select id from orders where code = $1 for update', [code]);
    // The customer read the order as awaiting payment and goes on to save an attempt.
    const res = pay(cookie, code);
    await someoneWaitsOnALock();
    await holder.client.query(
      `update orders set status = 'expired', expired_at = now() where code = $1`,
      [code],
    );
    await holder.client.query('commit');

    const answer = await res;
    expect(answer.status).toBe(409);
    expect((await errorOf(answer)).code).toBe('ORDER_NOT_PAYABLE');
    expect(await paymentsOf(code)).toEqual([]);
    expect(paystack.initialized).toHaveLength(0);
  });

  it('does not expire an order whose crashed attempt the customer replaces while the sweeper asks Paystack', async () => {
    const { cookie, code } = await customerWithOrder();
    await ageOrder(code, 40);
    // Saved 40 minutes ago, then the Worker died before Initialize answered: no checkout URL.
    await conn.client.query(
      `insert into payments (order_id, provider, reference, status, amount_kobo, created_at)
       select id, 'paystack', 'ESP-crashed-attempt', 'pending', total_kobo, now() - interval '40 minutes'
       from orders where code = $1`,
      [code],
    );
    // While the sweeper waits on Verify for the crashed attempt, the customer taps Pay again.
    let fresh: PayBody | undefined;
    paystack.beforeVerifyAnswers = async () => {
      const res = await pay(cookie, code);
      expect(res.status).toBe(200);
      fresh = (await res.json()) as PayBody;
    };

    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(0);
    expect(fresh).toBeDefined();
    expect(await orderStatus(code)).toBe('awaiting_payment');
    const rows = await paymentsOf(code);
    expect(rows.find((r) => r.reference === 'ESP-crashed-attempt')!.status).toBe('abandoned');
    expect(rows.find((r) => r.reference === fresh!.reference)!.status).toBe('pending');

    // Unpaid 30 minutes after the new checkout, the order expires and the attempt is closed.
    paystack.answer(fresh!.reference, 'abandoned');
    await ageCheckout(code, 31);
    expect(await expireUnpaidOrders(conn.db, paystack)).toBe(1);
    expect(await orderStatus(code)).toBe('expired');
    expect((await paymentsOf(code)).filter((r) => r.status === 'pending')).toEqual([]);
  });

  it('records a payment settled while the sweeper is expiring its order, without a deadlock', async () => {
    const { cookie, code } = await customerWithOrder();
    const reference = await startCheckout(cookie, code);
    paystack.pay(reference);

    // The sweeper's expiry transaction has the order (it takes the order before the attempt)...
    await holder.client.query('begin');
    await holder.client.query('select id from orders where code = $1 for update', [code]);
    // ...when the webhook arrives and settles the same attempt.
    const res = webhook(chargeSuccessBody(reference, DELIVERY_TOTAL));
    await someoneWaitsOnALock();
    // Had the webhook taken the attempt first, these two would now wait on each other.
    await holder.client.query(`update payments set status = 'abandoned' where reference = $1`, [
      reference,
    ]);
    await holder.client.query(
      `update orders set status = 'expired', expired_at = now() where code = $1`,
      [code],
    );
    await holder.client.query('commit');

    expect((await res).status).toBe(200);
    // The money is recorded and flagged for a refund, as for any payment after expiry.
    expect(await orderStatus(code)).toBe('expired');
    expect(await paymentsOf(code)).toMatchObject([{ reference, status: 'succeeded' }]);
    expect(await eventFor(reference)).toMatchObject({ last_error_code: 'PAID_AFTER_EXPIRY' });
  });
});
