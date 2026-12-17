import * as audit from '../audit';
import { staffNames } from '../identity';
import { queuePaymentAlert, type PaidWith } from '../notifications';
import {
  findCounterOrderForPayment,
  findCustomerOrderForPayment,
  findOrderForPayment,
  getCounterOrder,
  listUnpaidOrders,
  lockOrderForPayment,
  transition,
  type CounterStaff,
} from '../orders';
import type { OrderStatus } from '../orders';
import type { Db } from '../../shared/db';
import { AppError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { kobo, subtract } from '../../shared/money';
import { lagosDayRangeUtc } from '../../shared/time';
import { withTx, type Executor } from '../../shared/tx';
import type { PaystackGateway, VerifiedTransaction } from './gateway';
import {
  closePendingPayment,
  closePendingPaystackPayments,
  countEventAttempt,
  counterTotalsBetween,
  findPaymentForReceipt,
  findSucceededPayment,
  insertManualPayment,
  findLatestPayment,
  findPaystackPayment,
  findLiveAttemptForSweep,
  findPendingPaystackPayment,
  findWebhookEvent,
  insertPendingPayment,
  insertWebhookEvent,
  listUnprocessedEvents,
  markEventProcessed,
  markPaymentSucceeded,
  saveCheckoutUrl,
  type PaymentRow,
  type WebhookEventRow,
} from './repo';
import type { ManualChannel, PaymentProvider, PaymentStatus } from './tables';

/** A web order not paid this many minutes after it was placed is expired by the sweeper. */
export const UNPAID_ORDER_MINUTES = 30;
/** Most a counter confirmation may be over the order total before it is taken for a typo: ₦10,000. */
export const MAX_OVER_TOTAL_KOBO = 1_000_000;
/**
 * A live attempt still without a checkout this long after it was saved was left by a crash (the
 * Paystack call itself times out after 10 s); younger, another tap is still setting it up.
 */
export const STALE_ATTEMPT_SECONDS = 60;
/** After this many tries an event stays for someone to look at, and the sweeper stops. */
export const MAX_EVENT_ATTEMPTS = 20;
const SWEEP_BATCH = 100;
/** The audit action of a counter confirmation; its row keeps the cash tendered and the change. */
const MANUAL_CONFIRMED = 'payment.manual_confirmed';
/** A charge Paystack still reports in flight (transfer, USSD) is never expired before this. */
export const IN_FLIGHT_CAP_MINUTES = 120;
/** Paystack's statuses for a charge that may still succeed. */
const IN_FLIGHT = new Set(['ongoing', 'pending', 'processing', 'queued']);

/** Why a reference did not pay an order. Stored on the webhook event and logged. */
export type SettleProblem =
  | 'UNKNOWN_REFERENCE'
  | 'NOT_SUCCESSFUL'
  | 'CURRENCY_MISMATCH'
  | 'AMOUNT_MISMATCH'
  /** Paid, but the order had expired: the money is recorded and refunded from the dashboard. */
  | 'PAID_AFTER_EXPIRY'
  /** Paid, but the order was no longer awaiting payment (cancelled, or paid by another attempt). */
  | 'PAID_AFTER_CLOSE';

/** paid: the order went to the kitchen. retry: Paystack could not be asked, or a race; try later. */
export type SettleOutcome = 'paid' | 'already_paid' | 'retry' | SettleProblem;

/** Paystack tells us; we never take the browser's or the webhook body's word. */
const problemWith = (payment: PaymentRow, verified: VerifiedTransaction | null) => {
  if (!verified || verified.reference !== payment.reference) return 'NOT_SUCCESSFUL';
  if (verified.status !== 'success') return 'NOT_SUCCESSFUL';
  if (verified.currency !== 'NGN') return 'CURRENCY_MISMATCH';
  // The customer pays Paystack's fee, so Paystack charges our total plus the fee: what we asked
  // for must be exactly the total, and what was charged at least that. Without requested_amount a
  // fee on top can't be told apart from an overcharge, so only an exact charge pays.
  const requested = verified.requestedAmountKobo ?? verified.amountKobo;
  if (requested !== payment.amountKobo || verified.amountKobo < requested) return 'AMOUNT_MISMATCH';
  return null;
};

const isRace = (error: unknown) =>
  error instanceof AppError && error.code === 'INVALID_STATE_TRANSITION';

/**
 * Applies Verify's answer for one of our payments. If it is paid in full, records it and moves the
 * order to received in one transaction. Safe to run any number of times, and at the same time.
 */
const settleVerified = async (
  db: Db,
  payment: PaymentRow,
  verified: VerifiedTransaction | null,
): Promise<SettleOutcome> => {
  const problem = problemWith(payment, verified);
  if (problem) {
    // Money that arrived but does not match is someone's to look at; an unpaid checkout is not.
    if (problem === 'AMOUNT_MISMATCH' || problem === 'CURRENCY_MISMATCH') {
      flag(payment, problem);
      const order = await findOrderForPayment(db, payment.orderId);
      await queuePaymentAlert(db, {
        key: `payment:${payment.id}`,
        reason: problem,
        orderCode: order?.code ?? '',
        amountKobo: verified?.amountKobo ?? payment.amountKobo,
        reference: payment.reference,
      });
    }
    return problem;
  }
  try {
    const outcome = await withTx(db, async (tx): Promise<SettleOutcome> => {
      // The order before the payment row, like checkout and expiry, so none of them deadlock.
      const order = await lockOrderForPayment(tx, payment.orderId);
      if (!(await markPaymentSucceeded(tx, payment.id, verified!))) return 'already_paid';
      if (order?.status === 'awaiting_payment') {
        await transition(tx, order.id, 'received', { kind: 'system' });
        return 'paid';
      }
      const late = order?.status === 'expired' ? 'PAID_AFTER_EXPIRY' : 'PAID_AFTER_CLOSE';
      // In the same transaction as the payment record, so the alert can't be lost.
      await queuePaymentAlert(tx, {
        key: `payment:${payment.id}`,
        reason: late,
        orderCode: order?.code ?? '',
        amountKobo: verified!.amountKobo,
        reference: payment.reference,
      });
      return late;
    });
    if (outcome === 'PAID_AFTER_EXPIRY' || outcome === 'PAID_AFTER_CLOSE') flag(payment, outcome);
    if (outcome === 'paid') {
      logger.info({ event: 'payment_succeeded', entityType: 'order', entityId: payment.orderId });
    }
    return outcome;
  } catch (error) {
    // The order moved between our read and the update (e.g. the sweeper expired it): nothing was
    // written; the next try sees where it ended up.
    if (isRace(error)) return 'retry';
    throw error;
  }
};

const flag = (payment: PaymentRow, problem: SettleProblem) =>
  logger.warn({
    event: 'payment_needs_attention',
    entityType: 'payment',
    entityId: payment.id,
    errorCode: problem,
  });

/** Asks Paystack about one of our references and settles it. */
export const settleReference = async (
  db: Db,
  gateway: PaystackGateway,
  reference: string,
): Promise<SettleOutcome> => {
  const payment = await findPaystackPayment(db, reference);
  if (!payment) return 'UNKNOWN_REFERENCE';
  if (payment.status === 'succeeded') return 'already_paid';
  let verified: VerifiedTransaction | null;
  try {
    verified = await gateway.verify(reference);
  } catch {
    logger.warn({ event: 'paystack_unavailable', entityType: 'payment', entityId: payment.id });
    return 'retry';
  }
  return settleVerified(db, payment, verified);
};

// --- Pay ------------------------------------------------------------------------------------------

export type CheckoutStart = { authorizationUrl: string; reference: string };

/**
 * Starts (or returns) the Paystack checkout for the customer's order. The attempt and its reference
 * are committed before Paystack is called, so a webhook that beats the answer still finds them;
 * no transaction is open while Paystack is called. Paystack sends the customer back to the order's
 * page, /settings/orders/{code}, on `siteOrigin`: the origin the request came from, already checked
 * by csrf().
 */
export const startCheckout = async (
  db: Db,
  gateway: PaystackGateway,
  customer: { id: string; email: string },
  code: string,
  siteOrigin: string,
): Promise<CheckoutStart> => {
  const order = await findCustomerOrderForPayment(db, customer.id, code);
  if (!order) throw new AppError('NOT_FOUND');
  if (order.status !== 'awaiting_payment') throw new AppError('ORDER_NOT_PAYABLE');

  const live = await findPendingPaystackPayment(db, order.id, STALE_ATTEMPT_SECONDS);
  if (live?.checkoutUrl) return { authorizationUrl: live.checkoutUrl, reference: live.reference };
  if (live && !live.stale) throw new AppError('PAYMENT_IN_PROGRESS');
  if (live) {
    // A crash left this attempt without a checkout. Paystack may still have taken the money.
    let verified: VerifiedTransaction | null;
    try {
      verified = await gateway.verify(live.reference);
    } catch {
      throw new AppError('DEPENDENCY_UNAVAILABLE');
    }
    const outcome = await settleVerified(db, live, verified);
    if (outcome === 'retry') throw new AppError('PAYMENT_IN_PROGRESS');
    if (
      outcome !== 'NOT_SUCCESSFUL' &&
      outcome !== 'AMOUNT_MISMATCH' &&
      outcome !== 'CURRENCY_MISMATCH'
    ) {
      throw new AppError('ORDER_NOT_PAYABLE');
    }
    await closePendingPayment(db, live.id, 'abandoned');
  }

  const reference = `ESP-${crypto.randomUUID()}`;
  const payment = await withTx(
    db,
    async (tx) => {
      // The sweeper may have expired the order since it was read: ask again, holding the order.
      const now = await lockOrderForPayment(tx, order.id);
      if (now?.status !== 'awaiting_payment') throw new AppError('ORDER_NOT_PAYABLE');
      return insertPendingPayment(tx, {
        orderId: order.id,
        reference,
        amountKobo: order.totalKobo,
      });
    },
    {
      constraints: {
        payments_one_pending_per_order_key: { code: 'PAYMENT_IN_PROGRESS', field: null },
      },
    },
  );

  let checkout: { authorizationUrl: string };
  try {
    checkout = await gateway.initialize({
      email: customer.email,
      amountKobo: order.totalKobo,
      reference,
      callbackUrl: `${siteOrigin}/settings/orders/${encodeURIComponent(order.code)}`,
      metadata: { orderCode: order.code },
    });
  } catch {
    // No checkout URL ever reached the customer, so nothing can be paid on this reference.
    await closePendingPayment(db, payment.id, 'failed');
    logger.warn({ event: 'paystack_unavailable', entityType: 'payment', entityId: payment.id });
    throw new AppError('DEPENDENCY_UNAVAILABLE');
  }
  await saveCheckoutUrl(db, payment.id, checkout.authorizationUrl);
  return { authorizationUrl: checkout.authorizationUrl, reference };
};

// --- Back from Paystack ---------------------------------------------------------------------------

export type PaymentState = { orderStatus: OrderStatus; paymentStatus: PaymentStatus | null };

/**
 * Where the customer's order and its latest payment stand. While the order awaits payment on a
 * checkout, Paystack is asked first: the customer may be back before the webhook.
 */
export const getPaymentState = async (
  db: Db,
  gateway: PaystackGateway,
  customerId: string,
  code: string,
): Promise<PaymentState> => {
  const order = await findCustomerOrderForPayment(db, customerId, code);
  if (!order) throw new AppError('NOT_FOUND');
  const latest = await findLatestPayment(db, order.id);
  if (order.status !== 'awaiting_payment' || latest?.status !== 'pending' || !latest.checkoutUrl) {
    return { orderStatus: order.status, paymentStatus: latest?.status ?? null };
  }
  await settleReference(db, gateway, latest.reference);
  const now = await findOrderForPayment(db, order.id);
  const payment = await findLatestPayment(db, order.id);
  return { orderStatus: now!.status, paymentStatus: payment?.status ?? null };
};

// --- Webhook --------------------------------------------------------------------------------------

export type PaystackEvent = {
  type: string;
  reference: string;
  amountKobo: number | null;
  currency: string | null;
};

/** One processing try: Verify, settle, and mark the event done unless Paystack was out of reach. */
const processEvent = async (
  db: Db,
  gateway: PaystackGateway,
  event: WebhookEventRow,
): Promise<boolean> => {
  await countEventAttempt(db, event.id);
  const outcome = await settleReference(db, gateway, event.resourceRef);
  if (outcome === 'retry') return false;
  const problem = outcome === 'paid' || outcome === 'already_paid' ? null : outcome;
  if (problem === 'UNKNOWN_REFERENCE' || problem === 'NOT_SUCCESSFUL') {
    logger.warn({
      event: 'webhook_not_settled',
      entityType: 'webhook_event',
      entityId: String(event.id),
      errorCode: problem,
    });
  }
  await markEventProcessed(db, event.id, problem);
  return true;
};

/**
 * A signed webhook (the route checked the signature on the raw body). charge.success is stored once
 * however often it comes, then processed; anything else is ignored. Paystack gets 200 once the
 * event is stored, whether or not it could be processed: the sweeper retries it.
 */
export const receivePaystackEvent = async (
  db: Db,
  gateway: PaystackGateway,
  event: PaystackEvent,
): Promise<void> => {
  if (event.type !== 'charge.success') return;
  const stored =
    (await insertWebhookEvent(db, {
      eventType: event.type,
      resourceRef: event.reference,
      amountKobo: event.amountKobo,
      currency: event.currency,
    })) ?? (await findWebhookEvent(db, event.type, event.reference));
  if (!stored || stored.processedAt) return;
  await processEvent(db, gateway, stored);
};

// --- Sweepers (cron) ------------------------------------------------------------------------------

/**
 * Processes accepted webhook events left unprocessed (Paystack was out of reach, or the Worker
 * stopped). Returns how many it finished. Safe to run twice.
 */
export const retryWebhookEvents = async (db: Db, gateway: PaystackGateway): Promise<number> => {
  let done = 0;
  for (const event of await listUnprocessedEvents(db, MAX_EVENT_ATTEMPTS, SWEEP_BATCH)) {
    if (await processEvent(db, gateway, event)) done++;
  }
  return done;
};

/**
 * Expires web and counter orders still awaiting payment. A counter order expires
 * IN_FLIGHT_CAP_MINUTES after it was placed (a walk-in transfer can land late); a web order that never
 * reached checkout, UNPAID_ORDER_MINUTES after it was placed; one with a live checkout, UNPAID_ORDER_MINUTES after the
 * checkout started. Paystack is asked first, so a late payment pays the order instead; a charge it
 * still reports in flight (transfer, USSD) is left until IN_FLIGHT_CAP_MINUTES after the checkout
 * started; while Paystack can't be asked, the order is left for the next run. Returns how many it
 * expired. Safe to run twice.
 */
export const expireUnpaidOrders = async (db: Db, gateway: PaystackGateway): Promise<number> => {
  let expired = 0;
  const minutes = { web: UNPAID_ORDER_MINUTES, counter: IN_FLIGHT_CAP_MINUTES };
  for (const orderId of await listUnpaidOrders(db, minutes, SWEEP_BATCH)) {
    const live = await findLiveAttemptForSweep(db, orderId, {
      recent: UNPAID_ORDER_MINUTES,
      cap: IN_FLIGHT_CAP_MINUTES,
    });
    if (live) {
      // The 30 minutes run from the checkout, not from when the order was placed.
      if (live.recent) continue;
      let verified: VerifiedTransaction | null;
      try {
        verified = await gateway.verify(live.reference);
      } catch {
        logger.warn({ event: 'paystack_unavailable', entityType: 'payment', entityId: live.id });
        continue;
      }
      if (verified && IN_FLIGHT.has(verified.status) && !live.pastCap) continue;
      const outcome = await settleVerified(db, live, verified);
      if (outcome === 'paid' || outcome === 'already_paid' || outcome === 'retry') continue;
    }
    if (await expire(db, orderId, live?.id)) expired++;
  }
  return expired;
};

/**
 * Expires the order and abandons its pending attempt together. `paymentId` is the attempt the
 * sweeper checked (none if it found none). False, leaving the order for the next run, if the order
 * moved first or a checkout was saved after the sweeper looked: that one gets its own 30 minutes.
 */
const expire = async (db: Db, orderId: string, paymentId: string | undefined) => {
  try {
    return await withTx(db, async (tx) => {
      const order = await lockOrderForPayment(tx, orderId);
      if (order?.status !== 'awaiting_payment') return false;
      const live = await findPendingPaystackPayment(tx, orderId, STALE_ATTEMPT_SECONDS);
      if (live && live.id !== paymentId) return false;
      await closePendingPaystackPayments(tx, orderId, 'abandoned');
      await transition(tx, orderId, 'expired', { kind: 'system' });
      return true;
    });
  } catch (error) {
    if (isRace(error)) return false;
    throw error;
  }
};

export type ManualPaymentInput = {
  channel: ManualChannel;
  amountReceivedKobo: number;
  payerName?: string;
};

/**
 * Staff saw a counter order's money arrive (POS, bank app, or cash in hand): records the payment
 * (provider manual), moves the order to received and writes the audit row, in one transaction. Less
 * than the total, or more than MAX_OVER_TOTAL_KOBO over it (a slipped zero can't be undone), is
 * refused; a second tap, or an order no longer awaiting payment, gets ORDER_NOT_PAYABLE. For cash the
 * order total is recorded, since the change goes back; the tendered amount and change are audited.
 */
export const confirmManualPayment = async (
  db: Db,
  staff: CounterStaff,
  code: string,
  input: ManualPaymentInput,
) => {
  const order = await findCounterOrderForPayment(db, code);
  if (!order) throw new AppError('NOT_FOUND');
  if (order.status !== 'awaiting_payment') throw new AppError('ORDER_NOT_PAYABLE');
  if (input.amountReceivedKobo < order.totalKobo) {
    throw new AppError('AMOUNT_BELOW_TOTAL', { field: 'amountReceivedKobo' });
  }
  const received = kobo(input.amountReceivedKobo);
  const over = subtract(received, kobo(order.totalKobo));
  if (over > MAX_OVER_TOTAL_KOBO) {
    throw new AppError('AMOUNT_ABOVE_TOTAL', { field: 'amountReceivedKobo' });
  }
  const cash = input.channel === 'cash';
  const amountKobo = cash ? order.totalKobo : received;
  try {
    await withTx(db, async (tx) => {
      // The order before the payment row, like every payment transaction; it may have expired since.
      const now = await lockOrderForPayment(tx, order.id);
      if (now?.status !== 'awaiting_payment') throw new AppError('ORDER_NOT_PAYABLE');
      const paymentId = await insertManualPayment(tx, {
        orderId: order.id,
        amountKobo,
        channel: input.channel,
        confirmedByStaffId: staff.id,
        payerName: input.payerName ?? null,
      });
      if (!cash && over > 0) {
        // A transfer or card payment can't be handed back across the counter: support refunds it.
        await queuePaymentAlert(tx, {
          key: paymentId,
          reason: 'COUNTER_OVERPAID',
          orderCode: order.code,
          amountKobo: over,
          reference: null,
        });
      }
      await transition(tx, order.id, 'received', {
        kind: 'staff',
        staffId: staff.id,
        role: staff.role,
      });
      await audit.record(tx, {
        actor: { type: 'staff', id: staff.id, role: staff.role },
        action: MANUAL_CONFIRMED,
        entity: { type: 'payment', id: paymentId },
        after: {
          orderCode: order.code,
          channel: input.channel,
          amountKobo,
          orderTotalKobo: order.totalKobo,
          ...(cash && {
            tenderedKobo: received,
            changeKobo: over,
          }),
        },
      });
    });
  } catch (error) {
    // Another tap (or the expiry job) moved the order first; this one wrote nothing.
    if (isRace(error)) throw new AppError('ORDER_NOT_PAYABLE');
    throw error;
  }
  logger.info({ event: 'payment_succeeded', entityType: 'order', entityId: order.id });
  return getCounterOrder(db, code);
};

/** How an order was paid (provider, channel, reference, amount), for a refund alert. */
export const succeededPaymentOf = (db: Executor, orderId: string): Promise<PaidWith | undefined> =>
  findSucceededPayment(db, orderId);

/** How an order was paid, as a staff receipt shows it. */
export type ReceiptPayment = {
  provider: PaymentProvider;
  /** Paystack's channel (card, bank_transfer, ussd, …) or the counter's (bank_transfer, card, cash). */
  channel: string | null;
  /** The Paystack reference; null for a counter payment (its MAN-… reference is ours only). */
  reference: string | null;
  /** Never stored: Paystack's authorization (card details) is not kept. Always null. */
  cardLast4: null;
  /** Counter only: for cash, what the customer handed over; for a transfer or card, what arrived. */
  amountReceivedKobo: number | null;
  /**
   * Paystack only: its fee for this payment, as its verify answer gave it. Paystack keeps it from
   * the settlement; it is not part of the order's total. Null for a counter payment, or when
   * Paystack named none.
   */
  feesKobo: number | null;
  paidAt: Date | null;
  /** Counter only: the staff member who saw the money arrive. */
  confirmedByStaffId: string | null;
};

/**
 * The payment that paid the order (its first succeeded one), for a staff receipt; undefined when
 * there is none. Cash tendered is kept only on the confirmation's audit row (the payment holds
 * the order total, since the change goes back), so it is read from there.
 */
export const receiptPaymentOf = async (
  db: Executor,
  orderId: string,
): Promise<ReceiptPayment | undefined> => {
  const payment = await findPaymentForReceipt(db, orderId);
  if (!payment) return undefined;
  const manual = payment.provider === 'manual';
  let amountReceivedKobo: number | null = null;
  if (manual && payment.channel === 'cash') {
    const after = await audit.latestAfter(db, MANUAL_CONFIRMED, {
      type: 'payment',
      id: payment.id,
    });
    const tendered = after?.tenderedKobo;
    amountReceivedKobo = typeof tendered === 'number' ? tendered : null;
  } else if (manual) {
    amountReceivedKobo = payment.amountKobo;
  }
  return {
    provider: payment.provider,
    // markPaymentSucceeded stores 'unknown' when Paystack named no channel.
    channel: payment.channel === 'unknown' ? null : payment.channel,
    reference: manual ? null : payment.reference,
    cardLast4: null,
    amountReceivedKobo,
    feesKobo: manual ? null : payment.feesKobo,
    paidAt: payment.paidAt,
    confirmedByStaffId: payment.confirmedByStaffId,
  };
};

/** Counter money confirmed on one Lagos day, by channel and by staff member, for the end-of-day check. */
export const counterTotals = async (db: Db, date: string) => {
  let range: { start: Date; end: Date };
  try {
    range = lagosDayRangeUtc(date);
  } catch {
    throw new AppError('VALIDATION_ERROR', { field: 'date', message: 'That day does not exist.' });
  }
  const { start, end } = range;
  const rows = await counterTotalsBetween(db, start, end);
  const group = (key: 'channel' | 'staffId') => {
    const totals = new Map<string, { count: number; totalKobo: number }>();
    for (const row of rows) {
      const entry = totals.get(row[key]) ?? { count: 0, totalKobo: 0 };
      entry.count += row.count;
      entry.totalKobo += row.totalKobo;
      totals.set(row[key], entry);
    }
    return [...totals].map(([name, entry]) => ({ [key]: name, ...entry }));
  };
  const byStaff = group('staffId') as { staffId: string; count: number; totalKobo: number }[];
  const names = await staffNames(
    db,
    byStaff.map((entry) => entry.staffId),
  );
  return {
    date,
    count: rows.reduce((n, row) => n + row.count, 0),
    totalKobo: rows.reduce((n, row) => n + row.totalKobo, 0),
    byChannel: group('channel') as { channel: string; count: number; totalKobo: number }[],
    // An id with no staff row gets an empty name rather than failing the day's totals.
    byStaff: byStaff.map((entry) => ({ ...entry, staffName: names.get(entry.staffId) ?? '' })),
  };
};
