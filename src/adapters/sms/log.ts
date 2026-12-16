import type { SmsCodeMessage, SmsSender } from '../../modules/identity';

/**
 * Local and preview only (APP_ENV local or preview): writes the code to the Worker's log instead
 * of texting it, so phone verification can be tried without Termii. The number is never logged.
 * Writes with console.log directly: the shared logger has no field for a code, on purpose.
 */
export class LogSmsSender implements SmsSender {
  constructor(private readonly write: (line: string) => void = (line) => console.log(line)) {}

  async sendCode(message: SmsCodeMessage): Promise<void> {
    this.write(
      JSON.stringify({
        level: 'info',
        event: 'sms_code_not_sent',
        code: message.code,
        expiresInMinutes: message.expiresInMinutes,
      }),
    );
  }
}
