import { describe, expect, it } from 'vitest';
import { LogSmsSender } from './log';
import { TermiiSmsSender } from './termii';

const config = { apiKey: 'test-key-not-real', senderId: 'eSweet', baseUrl: 'https://termii.test' };
const message = { to: '+2348031234567', code: '482913', expiresInMinutes: 10 };

const recorder = (status: number) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"message":"Successfully Sent"}', { status });
  }) as unknown as typeof fetch;
  return { calls, send };
};

describe('TermiiSmsSender', () => {
  it('posts one dnd text with the code to the number, without the plus', async () => {
    const { calls, send } = recorder(200);

    await new TermiiSmsSender(config, send).sendCode(message);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://termii.test/api/sms/send');
    expect(calls[0]!.init.method).toBe('POST');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      api_key: 'test-key-not-real',
      to: '2348031234567',
      from: 'eSweet',
      type: 'plain',
      channel: 'dnd',
    });
    expect(body.sms).toContain('482913');
    expect(body.sms).toContain('expires in 10 minutes');
  });

  it('throws on a refusal, without the number, the code or the key in the error', async () => {
    const { send } = recorder(400);
    const error = await new TermiiSmsSender(config, send).sendCode(message).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).toBe('Termii answered 400');
  });

  it('throws when Termii cannot be reached', async () => {
    const send = (async () => {
      throw new TypeError('network down');
    }) as unknown as typeof fetch;
    await expect(new TermiiSmsSender(config, send).sendCode(message)).rejects.toThrow();
  });
});

describe('LogSmsSender', () => {
  it('logs the code, never the number', async () => {
    const lines: string[] = [];
    await new LogSmsSender((line) => lines.push(line)).sendCode(message);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      level: 'info',
      event: 'sms_code_not_sent',
      code: '482913',
      expiresInMinutes: 10,
    });
    expect(lines[0]).not.toContain('8031234567');
  });
});
