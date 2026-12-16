/**
 * Sending a 6-digit code by SMS. The module defines the interface; the Termii adapter
 * (src/adapters/sms) implements it, local and preview use one that only logs the code, and tests
 * use a fake. Called only after the database work is done, never inside a transaction.
 */
export type SmsCodeMessage = {
  /** +234 and ten digits (normaliseNigerianPhone). */
  to: string;
  code: string;
  /** How long the code lasts (CODE_MINUTES), for the message to state. */
  expiresInMinutes: number;
};

export interface SmsSender {
  /** Throws if the provider refuses or can't be reached. */
  sendCode(message: SmsCodeMessage): Promise<void>;
}
