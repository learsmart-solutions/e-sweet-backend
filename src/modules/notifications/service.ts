import { errorFacts } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { formatNaira, kobo } from '../../shared/money';
import type { Executor } from '../../shared/tx';
import {
  claimDueMessages,
  finishMessage,
  insertMessage,
  retryMessageLater,
  type OutboxRow,
} from './repo';
import type { NotificationSender, OutgoingEmail } from './sender';
import type { NotificationKind } from './tables';

/** Tries per message before it is given up (status failed). */
export const MAX_SEND_ATTEMPTS = 5;
const BATCH = 20;
const LEASE_SECONDS = 120;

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
  | 'CANCELLED_AFTER_PAYMENT';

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
  },
): Promise<void> => {
  await insertMessage(exec, {
    kind: 'payment_needs_attention',
    dedupeKey: `payment_needs_attention:${alert.key}:${alert.reason}`,
    userId: null,
    payload: {
      orderCode: alert.orderCode,
      amountKobo: alert.amountKobo,
      reference: alert.reference,
      reason: alert.reason,
    },
  });
};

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
        text: `Your order ${code} has left the kitchen with our rider. Keep your phone close.`,
      };
    case 'payment_needs_attention': {
      const reason = str(payload.reason) as AttentionReason;
      const amount = num(payload.amountKobo);
      const reference = str(payload.reference);
      return {
        subject: `Payment needs attention: order ${code}`,
        text:
          `${ALERT_TEXT[reason] ?? reason}\n\n` +
          `Order: ${code}\n` +
          `Amount: ${amount === null ? 'unknown' : formatNaira(kobo(amount))}\n` +
          (reference ? `Paystack reference: ${reference}\n` : '') +
          `Reason: ${reason}\n\n` +
          'If the customer paid, refund them from the Paystack dashboard (or at the counter for a ' +
          'counter order).',
      };
    }
  }
};

/** Where messages go: the customer's address (undefined if the account is gone) or support's. */
export type Recipients = {
  customerEmail: (exec: Executor, userId: string) => Promise<string | undefined>;
  supportEmail: string;
};

/** Seconds before the next try: 1, 2, 4, 8 minutes. */
const backoffSeconds = (attempts: number) => 60 * 2 ** Math.max(0, attempts - 1);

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
  let sent = 0;
  for (const message of await claimDueMessages(db, BATCH, LEASE_SECONDS)) {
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
    message.userId === null
      ? recipients.supportEmail
      : await recipients.customerEmail(db, message.userId);
  if (!to) {
    // The account was deleted since: nobody to tell.
    await finishMessage(db, message.id, 'skipped', 'NO_RECIPIENT');
    return false;
  }
  const email: OutgoingEmail = {
    to,
    ...compose(message.kind, message.payload),
    idempotencyKey: `notification-${message.id}`,
  };
  try {
    await sender.sendEmail(email);
  } catch (error) {
    const giveUp = message.attempts >= MAX_SEND_ATTEMPTS;
    logger.warn({
      event: giveUp ? 'notification_failed' : 'notification_retry',
      entityType: 'notification',
      entityId: message.id,
      ...errorFacts(error),
    });
    if (giveUp) await finishMessage(db, message.id, 'failed', 'SEND_FAILED');
    else await retryMessageLater(db, message.id, backoffSeconds(message.attempts), 'SEND_FAILED');
    return false;
  }
  await finishMessage(db, message.id, 'sent');
  return true;
};
