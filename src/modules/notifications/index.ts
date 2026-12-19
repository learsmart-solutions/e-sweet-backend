// Public surface of the notifications module. Other modules import only from this file.
export type { NotificationSender, OutgoingEmail } from './sender';
export {
  MAX_ALERT_ATTEMPTS,
  MAX_SEND_ATTEMPTS,
  cleanUpOutbox,
  countUnsentAlerts,
  queueCustomerOrderEmail,
  ownerReportQueued,
  queueOwnerReport,
  queuePaymentAlert,
  sendDueNotifications,
  type AttentionReason,
  type CustomerOrderEvent,
  type PaidWith,
  type Recipients,
} from './service';
