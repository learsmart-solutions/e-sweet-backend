// Public surface of the notifications module. Other modules import only from this file.
export type { NotificationSender, OutgoingEmail } from './sender';
export {
  MAX_SEND_ATTEMPTS,
  queueCustomerOrderEmail,
  queuePaymentAlert,
  sendDueNotifications,
  type AttentionReason,
  type CustomerOrderEvent,
  type Recipients,
} from './service';
