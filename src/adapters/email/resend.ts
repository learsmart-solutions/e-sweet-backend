import type { EmailCodeMessage, EmailCodePurpose, EmailSender } from '../../modules/identity';
import type { NotificationSender, OutgoingEmail } from '../../modules/notifications';

const SUBJECTS: Record<EmailCodePurpose, string> = {
  verify_email: "Your e'sweet verification code",
  reset_password: "Your e'sweet password reset code",
};

const INTROS: Record<EmailCodePurpose, string> = {
  verify_email: 'Use this code to verify your email for e’sweet:',
  reset_password: 'Use this code to reset your e’sweet password:',
};

const TIMEOUT_MS = 10_000;

/**
 * Sends code emails through Resend's HTTP API. Throws on any failure (a non-2xx answer, a timeout,
 * no network); the error never holds the address or the code.
 */
export class ResendEmailSender implements EmailSender, NotificationSender {
  constructor(
    private readonly config: { apiKey: string; from: string; replyTo: string },
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async sendCode(message: EmailCodeMessage): Promise<void> {
    const res = await this.send('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.config.from,
        reply_to: this.config.replyTo,
        to: [message.to],
        subject: SUBJECTS[message.purpose],
        text:
          `${INTROS[message.purpose]}\n\n${message.code}\n\n` +
          `It expires in ${message.expiresInMinutes} minutes. ` +
          'If you did not ask for it, you can ignore this email.',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  }

  /** Order emails and alerts. Resend drops a repeat with the same Idempotency-Key (24 hours). */
  async sendEmail(email: OutgoingEmail): Promise<void> {
    const res = await this.send('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': email.idempotencyKey,
      },
      body: JSON.stringify({
        from: this.config.from,
        reply_to: this.config.replyTo,
        to: typeof email.to === 'string' ? [email.to] : [...email.to],
        subject: email.subject,
        text: email.text,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  }
}
