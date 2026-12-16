import type { SmsCodeMessage, SmsSender } from '../../modules/identity';

const TIMEOUT_MS = 10_000;

/**
 * Sends code texts through Termii's messaging API. The "dnd" channel is the transactional route
 * that also reaches numbers on Do-Not-Disturb, which most Nigerian lines are; it needs an
 * approved sender ID. Throws on any failure (a non-2xx answer, a timeout, no network); the error
 * never holds the number or the code.
 */
export class TermiiSmsSender implements SmsSender {
  constructor(
    private readonly config: { apiKey: string; senderId: string; baseUrl: string },
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async sendCode(message: SmsCodeMessage): Promise<void> {
    const res = await this.send(`${this.config.baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.config.apiKey,
        // Termii takes the number in international form without the plus.
        to: message.to.replace(/^\+/, ''),
        from: this.config.senderId,
        sms:
          `Your e'sweet code is ${message.code}. It expires in ${message.expiresInMinutes} ` +
          "minutes. Don't share it with anyone.",
        type: 'plain',
        channel: 'dnd',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Termii answered ${res.status}`);
  }
}
