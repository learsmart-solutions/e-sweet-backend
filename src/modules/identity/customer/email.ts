/**
 * Sending a 6-digit code by email. The module defines the interface; the Resend adapter
 * (src/adapters/email) implements it, and tests use a fake. Called only after the database work is
 * done, never inside a transaction.
 */
export type EmailCodePurpose = 'verify_email' | 'reset_password';

export type EmailCodeMessage = { to: string; code: string; purpose: EmailCodePurpose };

export interface EmailSender {
  /** Throws if the provider refuses or can't be reached. */
  sendCode(message: EmailCodeMessage): Promise<void>;
}
