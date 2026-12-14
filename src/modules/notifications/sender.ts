/**
 * Sending one email. The module defines the interface; the Resend adapter (src/adapters/email)
 * implements it, and tests use a fake. Never called inside a transaction.
 */
export type OutgoingEmail = {
  /** One address, or several for a message to the business (e.g. the owners' daily report). */
  to: string | readonly string[];
  subject: string;
  text: string;
  /** The same for every try of one message, so the provider can drop a repeat. */
  idempotencyKey: string;
};

export interface NotificationSender {
  /** Throws if the provider refuses or can't be reached. */
  sendEmail(email: OutgoingEmail): Promise<void>;
}
