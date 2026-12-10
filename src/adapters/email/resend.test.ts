import { describe, expect, it } from 'vitest';
import { ResendEmailSender } from './resend';

const config = {
  apiKey: 'test-key-not-real',
  from: "e'sweet <codes@esweet.test>",
  replyTo: 'support@esweet.test',
};

const recorder = (status: number) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  return { calls, send };
};

describe('ResendEmailSender', () => {
  it('posts one email with the code to the address, with the key as a bearer token', async () => {
    const { calls, send } = recorder(200);

    await new ResendEmailSender(config, send).sendCode({
      to: 'ada@esweet.test',
      code: '482913',
      purpose: 'verify_email',
      expiresInMinutes: 10,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key-not-real');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      from: config.from,
      reply_to: 'support@esweet.test',
      to: ['ada@esweet.test'],
    });
    expect(body.text).toContain('482913');
    expect(body.subject).toContain('verification');
  });

  it('states the expiry it is given, not a number of its own', async () => {
    const { calls, send } = recorder(200);
    await new ResendEmailSender(config, send).sendCode({
      to: 'ada@esweet.test',
      code: '482913',
      purpose: 'verify_email',
      expiresInMinutes: 7,
    });
    expect(JSON.parse(String(calls[0]!.init.body)).text).toContain('It expires in 7 minutes.');
  });

  it('uses the reset wording for a reset code', async () => {
    const { calls, send } = recorder(200);
    await new ResendEmailSender(config, send).sendCode({
      to: 'ada@esweet.test',
      code: '111222',
      purpose: 'reset_password',
      expiresInMinutes: 10,
    });
    expect(JSON.parse(String(calls[0]!.init.body)).subject).toContain('password reset');
  });

  it('throws on a refusal, without the address or the code in the error', async () => {
    const { send } = recorder(422);
    const error = (await new ResendEmailSender(config, send)
      .sendCode({
        to: 'ada@esweet.test',
        code: '482913',
        purpose: 'verify_email',
        expiresInMinutes: 10,
      })
      .then(() => undefined)
      .catch((e: unknown) => e)) as Error;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain('ada@esweet.test');
    expect(error.message).not.toContain('482913');
  });

  it('sends an order email with its idempotency key, and throws on a refusal', async () => {
    const { calls, send } = recorder(200);
    const email = {
      to: 'ada@esweet.test',
      subject: 'Your order ES-123456 is confirmed',
      text: 'Thank you!',
      idempotencyKey: 'notification-abc',
    };
    await new ResendEmailSender(config, send).sendEmail(email);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe('notification-abc');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      to: ['ada@esweet.test'],
      subject: email.subject,
      text: 'Thank you!',
    });
    const refused = recorder(500);
    await expect(new ResendEmailSender(config, refused.send).sendEmail(email)).rejects.toThrow(
      'Resend answered 500',
    );
  });
});
