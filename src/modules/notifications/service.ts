import { errorFacts } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { formatNaira, kobo } from '../../shared/money';
import type { Executor } from '../../shared/tx';
import {
  BUSINESS_KINDS,
  claimDueMessages,
  messageQueued,
  failStaleAtLimit,
  finishMessage,
  insertMessage,
  retryMessageLater,
  type OutboxRow,
  countUnsent,
  deleteFinishedBefore,
} from './repo';
import type { NotificationSender, OutgoingEmail } from './sender';
import type { NotificationKind } from './tables';

/** Tries per customer email before it is given up (status failed). */
export const MAX_SEND_ATTEMPTS = 5;
/**
 * Tries per message to the business (payment alerts, the owner's daily report): with the wait
 * capped at an hour, about 22 hours of retries, inside the 24 hours Resend honours an idempotency
 * key, so a Resend outage never loses one quietly.
 */
export const MAX_ALERT_ATTEMPTS = 28;
const LIMITS = { customer: MAX_SEND_ATTEMPTS, alert: MAX_ALERT_ATTEMPTS };
const BATCH = 20;
/** Longer than a whole batch can take (20 sends × 10 s timeout), so no run takes over a live one. */
const LEASE_SECONDS = 300;
const MAX_BACKOFF_SECONDS = 3600;

export type CustomerOrderEvent =
  'order_confirmed' | 'order_ready_for_pickup' | 'order_out_for_delivery';

/**
 * Queues an email to the customer about their order, in the caller's transaction. One per order
 * and kind, however often it is called.
 */
export const queueCustomerOrderEmail = async (
  exec: Executor,
  kind: CustomerOrderEvent,
  order: { id: string; code: string; userId: string; callNumber: number | null },
): Promise<void> => {
  await insertMessage(exec, {
    kind,
    dedupeKey: `${kind}:${order.id}`,
    userId: order.userId,
    payload: { orderCode: order.code, callNumber: order.callNumber },
  });
};

/** Why money needs a person to look at it, usually to refund it from the Paystack dashboard. */
export type AttentionReason =
  | 'PAID_AFTER_EXPIRY'
  | 'PAID_AFTER_CLOSE'
  | 'AMOUNT_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'REJECTED_AFTER_PAYMENT'
  | 'CANCELLED_AFTER_PAYMENT'
  | 'DELIVERY_FAILED_AFTER_PAYMENT'
  | 'COUNTER_OVERPAID';

/**
 * Queues an alert to the business (support) about money that needs attention. No customer details:
 * the order code, amount, reference and reason are enough to find it in the dashboard. `key` names
 * the event (a payment or an order move), so it is sent once however often it is recorded.
 */
export const queuePaymentAlert = async (
  exec: Executor,
  alert: {
    key: string;
    reason: AttentionReason;
    orderCode: string;
    amountKobo: number;
    reference: string | null;
    /** Set for an order rejected or cancelled after payment: its payment is looked up when sending. */
    orderId?: string;
    /** The staff's reason for a reject, cancel or failed delivery. Only ever sent to support. */
    note?: string;
  },
): Promise<void> => {
  await insertMessage(exec, {
    kind: 'payment_needs_attention',
    dedupeKey: `payment_needs_attention:${alert.key}:${alert.reason}`,
    userId: null,
    payload: {
      orderCode: alert.orderCode,
      ...(alert.orderId && { orderId: alert.orderId }),
      ...(alert.note && { note: alert.note }),
      amountKobo: alert.amountKobo,
      reference: alert.reference,
      reason: alert.reason,
    },
  });
};

/** Sent and skipped messages are kept this long, then the daily job deletes them. */
export const OUTBOX_KEEP_DAYS = 30;

/** Daily job: deletes sent and skipped messages older than OUTBOX_KEEP_DAYS. Returns how many. */
export const cleanUpOutbox = (exec: Executor): Promise<number> =>
  deleteFinishedBefore(exec, OUTBOX_KEEP_DAYS);

/** Support alerts that failed or haven't gone yet, for the daily report: none is lost quietly. */
export const countUnsentAlerts = (exec: Executor): Promise<number> =>
  countUnsent(exec, 'payment_needs_attention');

/**
 * Queues the owner's report for one Lagos day, written by the reporting module (totals only, no
 * personal data). Keyed by the day, so a job that runs twice queues it once. True when queued.
 */
const ownerReportKey = (date: string) => `daily_report:${date}`;

export const queueOwnerReport = (
  exec: Executor,
  report: { date: string; subject: string; text: string },
): Promise<boolean> =>
  insertMessage(exec, {
    kind: 'owner_daily_report',
    dedupeKey: ownerReportKey(report.date),
    userId: null,
    payload: { date: report.date, subject: report.subject, text: report.text },
  });

const ALERT_TEXT: Record<AttentionReason, string> = {
  PAID_AFTER_EXPIRY:
    'The customer paid after the order had expired. The order did not go to the kitchen.',
  PAID_AFTER_CLOSE:
    'The customer paid for an order that was already closed (cancelled or paid another way).',
  AMOUNT_MISMATCH:
    'Paystack reports an amount that does not match the order total. The order was not paid.',
  CURRENCY_MISMATCH: 'Paystack reports a currency other than naira. The order was not paid.',
  REJECTED_AFTER_PAYMENT: 'The kitchen rejected this order after it was paid.',
  CANCELLED_AFTER_PAYMENT: 'This order was cancelled after it was paid.',
  DELIVERY_FAILED_AFTER_PAYMENT: 'This paid order could not be delivered and was cancelled.',
  COUNTER_OVERPAID:
    'A counter payment was more than the order total. The amount is the extra to give back.',
};

const CHANNEL_NAMES: Record<string, string> = {
  cash: 'cash',
  card: 'card',
  bank_transfer: 'bank transfer',
};

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const num = (value: unknown) => (typeof value === 'number' ? value : null);

/** The subject and text of a message, from its kind and payload only. */
export const compose = (
  kind: NotificationKind,
  payload: Record<string, unknown>,
): { subject: string; text: string } => {
  const code = str(payload.orderCode);
  const callNumber = num(payload.callNumber);
  const number = callNumber === null ? '' : ` Your call-out number is ${callNumber}.`;
  switch (kind) {
    case 'order_confirmed':
      return {
        subject: `Your e'sweet order ${code} is confirmed`,
        text:
          `Thank you! We have your payment and the kitchen has your order ${code}.${number}\n\n` +
          'You can follow it under your orders on the e’sweet site.',
      };
    case 'order_ready_for_pickup':
      return {
        subject: `Your e'sweet order ${code} is ready for pickup`,
        text: `Your order ${code} is ready. Come to the counter${callNumber === null ? '' : ` and give number ${callNumber}`}.`,
      };
    case 'order_out_for_delivery':
      return {
        subject: `Your e'sweet order ${code} is on its way`,
        text: `Your order ${code} has left the kitchen with our driver. Keep your phone close.`,
      };
    case 'owner_daily_report':
      // Written when it was queued (see queueOwnerReport).
      return { subject: str(payload.subject), text: str(payload.text) };
    case 'payment_needs_attention': {
      const reason = str(payload.reason) as AttentionReason;
      const amount = num(payload.amountKobo);
      const reference = str(payload.reference);
      const paid = num(payload.paidKobo);
      const note = str(payload.note);
      const naira = (value: number | null) =>
        value === null ? 'unknown' : formatNaira(kobo(value));
      const how =
        str(payload.paidProvider) === 'manual'
          ? `at the counter (${CHANNEL_NAMES[str(payload.paidChannel)] ?? str(payload.paidChannel)})`
          : `by Paystack (${str(payload.paidChannel) || 'unknown'})`;
      return {
        subject: `Payment needs attention: order ${code}`,
        text:
          `${ALERT_TEXT[reason] ?? reason}\n\n` +
          `Order: ${code}\n` +
          (paid === null
            ? `Amount: ${naira(amount)}\n`
            : `Order total: ${naira(amount)}\nPaid: ${naira(paid)} ${how}\n`) +
          (reference ? `Reference: ${reference}\n` : '') +
          `Reason: ${reason}\n` +
          (note ? `Staff note: ${note}\n` : '') +
          '\n' +
          'If the customer paid, refund them from the Paystack dashboard (or at the counter for a ' +
          'counter order).',
      };
    }
  }
};

/** The succeeded payment of an order, for a refund alert. */
export type PaidWith = {
  provider: string;
  channel: string | null;
  reference: string;
  amountKobo: number;
};

/**
 * What sending needs from outside this module: the customer's address (undefined if the account is
 * gone), the alert address (ALERT_EMAIL), the owners' addresses (OWNER_REPORT_EMAIL), an order's
 * succeeded payment, and a subject tag for messages to the business outside production (e.g.
 * "[staging] ", empty in production).
 */
export type Recipients = {
  customerEmail: (exec: Executor, userId: string) => Promise<string | undefined>;
  alertEmail: string;
  ownerReportEmails: readonly string[];
  paymentOf: (exec: Executor, orderId: string) => Promise<PaidWith | undefined>;
  subjectTag: string;
};

/** Whether the owner's report for that Lagos day was ever queued, sent or not. */
export const ownerReportQueued = (exec: Executor, date: string): Promise<boolean> =>
  messageQueued(exec, ownerReportKey(date));

const isAlert = (message: OutboxRow) => message.kind === 'payment_needs_attention';
/** For the business, not a customer: more tries, and an error (not a warning) when one is lost. */
const forBusiness = (kind: NotificationKind) =>
  (BUSINESS_KINDS as readonly NotificationKind[]).includes(kind);
const maxAttempts = (message: OutboxRow) =>
  forBusiness(message.kind) ? MAX_ALERT_ATTEMPTS : MAX_SEND_ATTEMPTS;

/** Seconds before the next try: 1, 2, 4, 8 … minutes, never more than an hour. */
const backoffSeconds = (attempts: number) =>
  Math.min(MAX_BACKOFF_SECONDS, 60 * 2 ** Math.min(20, Math.max(0, attempts - 1)));

/**
 * Sends the messages that are due, one at a time, outside any transaction. A failure is retried
 * later, up to MAX_SEND_ATTEMPTS. Each message is claimed before it is sent, so two runs never send
 * the same one; if a run dies after sending but before recording it, the next run tries again
 * with the same idempotency key. Returns how many were sent. Safe to run twice and at once.
 */
export const sendDueNotifications = async (
  db: Executor,
  sender: NotificationSender,
  recipients: Recipients,
): Promise<number> => {
  for (const stale of await failStaleAtLimit(db, LIMITS)) {
    logger[forBusiness(stale.kind) ? 'error' : 'warn']({
      event: 'notification_failed',
      entityType: 'notification',
      entityId: stale.id,
    });
  }
  let sent = 0;
  for (const message of await claimDueMessages(db, BATCH, LEASE_SECONDS, LIMITS)) {
    if (await sendOne(db, sender, recipients, message)) sent++;
  }
  return sent;
};

const sendOne = async (
  db: Executor,
  sender: NotificationSender,
  recipients: Recipients,
  message: OutboxRow,
): Promise<boolean> => {
  const to =
    message.kind === 'owner_daily_report'
      ? recipients.ownerReportEmails
      : message.userId === null
        ? recipients.alertEmail
        : await recipients.customerEmail(db, message.userId);
  if (!to || to.length === 0) {
    // The account was deleted since, or no owner address is set: nobody to tell.
    await finishMessage(db, message, 'skipped', 'NO_RECIPIENT');
    return false;
  }
  let payload: Record<string, unknown> = message.payload;
  const orderId = message.payload.orderId;
  if (isAlert(message) && typeof orderId === 'string') {
    const paid = await recipients.paymentOf(db, orderId);
    if (paid) {
      payload = {
        ...payload,
        reference: paid.reference,
        paidKobo: paid.amountKobo,
        paidProvider: paid.provider,
        paidChannel: paid.channel,
      };
    }
  }
  const { subject, text } = compose(message.kind, payload);
  const email: OutgoingEmail = {
    to,
    subject: message.userId === null ? `${recipients.subjectTag}${subject}` : subject,
    text,
    idempotencyKey: `notification-${message.id}`,
  };
  try {
    await sender.sendEmail(email);
  } catch (error) {
    const giveUp = message.attempts >= maxAttempts(message);
    // A lost payment alert means a refund nobody hears about, a lost report a day the owner never
    // sees: errors, not warnings.
    logger[giveUp && forBusiness(message.kind) ? 'error' : 'warn']({
      event: giveUp ? 'notification_failed' : 'notification_retry',
      entityType: 'notification',
      entityId: message.id,
      ...errorFacts(error),
    });
    if (giveUp) await finishMessage(db, message, 'failed', 'SEND_FAILED');
    else await retryMessageLater(db, message, backoffSeconds(message.attempts), 'SEND_FAILED');
    return false;
  }
  // False when another run took the row over meanwhile; it records the outcome instead.
  return finishMessage(db, message, 'sent');
};
