import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger, OTHER_ERROR_NAME, REDACTED, type LogFields } from './logger';

// Personal data that must never reach a log line, in any of the shapes below.
const EMAIL = 'ada.obi@example.com';
const PHONE = '+2348031234567';
const LOCAL_PHONE = '0803 123 4567';
const TOKEN = 'sk_test_abcdef123456';
const NAME = 'Adaeze Obi';
const SECRETS = [EMAIL, PHONE, LOCAL_PHONE, '8031234567', TOKEN, NAME, 'ada.obi', 'Adaeze'];

let lines: string[];
const spies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  lines = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    spies.push(
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      }),
    );
  }
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const output = () => lines.join('\n');
const expectNoPersonalData = () => {
  for (const secret of SECRETS) expect(output()).not.toContain(secret);
};

// Callers can always bypass the type with a cast; the logger must still drop what they pass.
const untyped = (fields: Record<string, unknown>) => fields as unknown as LogFields;

describe('logger', () => {
  it('writes one JSON line with the level and the allowed fields', () => {
    logger.info({ event: 'order_created', requestId: 'r-1', entityId: 'o-1', count: 2 });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      level: 'info',
      event: 'order_created',
      requestId: 'r-1',
      entityId: 'o-1',
      count: 2,
    });
  });

  it('drops nested objects and arrays, however deep the personal data is', () => {
    logger.error(
      untyped({
        event: 'checkout_failed',
        order: { customer: { phone: PHONE, email: EMAIL, name: NAME } },
        items: [{ note: `call ${PHONE}` }, [EMAIL]],
        entityId: { phone: PHONE },
        userId: [EMAIL],
      }),
    );

    expect(JSON.parse(lines[0]!)).toEqual({ level: 'error', event: 'checkout_failed' });
    expectNoPersonalData();
  });

  it('drops headers, bodies, Zod issues, error causes and pg details passed under any key', () => {
    const pgError = Object.assign(new Error(`duplicate key value`), {
      code: '23505',
      detail: `Key (email)=(${EMAIL}) already exists.`,
      cause: new Error(`phone ${PHONE}`),
    });
    logger.warn(
      untyped({
        event: 'noise',
        headers: { Authorization: `Bearer ${TOKEN}`, Cookie: `session=${TOKEN}` },
        authorization: `Bearer ${TOKEN}`,
        body: JSON.stringify({ email: EMAIL, phone: PHONE, name: NAME }),
        issues: [{ path: ['email'], message: 'Invalid', received: EMAIL }],
        error: pgError,
        cause: pgError.cause,
        detail: pgError.detail,
        msisdn: PHONE,
        email: EMAIL,
        name: NAME,
      }),
    );

    expect(JSON.parse(lines[0]!)).toEqual({ level: 'warn', event: 'noise' });
    expectNoPersonalData();
  });

  it('redacts an allowed key whose value looks like an email or a phone number', () => {
    logger.info({ event: EMAIL, entityId: PHONE, userId: LOCAL_PHONE, role: '2348031234567' });
    logger.info({ event: `sent to ${EMAIL}`, entityId: 'ref 08031234567 x' });

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 'info',
      event: REDACTED,
      entityId: REDACTED,
      userId: REDACTED,
      role: REDACTED,
    });
    expect(JSON.parse(lines[1]!)).toEqual({ level: 'info', event: REDACTED, entityId: REDACTED });
    expectNoPersonalData();
  });

  it('keeps UUIDs whose groups happen to be all digits', () => {
    const id = '12345678-1234-4123-8123-123456789012';
    logger.info({ event: 'request', requestId: id });

    expect(JSON.parse(lines[0]!)).toMatchObject({ requestId: id });
  });

  it('strips CR and LF so a value cannot forge a second log line', () => {
    logger.info({ event: 'a\r\n{"level":"error","event":"forged"}' });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
    expect(JSON.parse(lines[0]!).event).toBe('a {"level":"error","event":"forged"}');
  });

  it('caps long values', () => {
    logger.info({ event: 'x'.repeat(5_000) });

    expect((JSON.parse(lines[0]!).event as string).length).toBe(200);
  });

  it('drops values of the wrong type, including non-finite numbers', () => {
    logger.info(untyped({ event: 'e', status: '500', count: Number.NaN, durationMs: Infinity }));

    expect(JSON.parse(lines[0]!)).toEqual({ level: 'info', event: 'e' });
  });

  it('never throws: circular objects, throwing getters, a failing console', () => {
    const circular: Record<string, unknown> = { phone: PHONE };
    circular.self = circular;
    const hostile = {
      event: 'e',
      get userId(): string {
        throw new Error(EMAIL);
      },
    };

    expect(() => logger.info(untyped({ event: 'e', circular, entityId: circular }))).not.toThrow();
    expect(() => logger.info(hostile as unknown as LogFields)).not.toThrow();

    vi.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('console is broken');
    });
    expect(() => logger.info({ event: 'e' })).not.toThrow();
    expectNoPersonalData();
  });

  describe('errorName and configKey only take values from fixed lists', () => {
    class NamedAfterEmail extends Error {
      override name = EMAIL;
    }
    class NamedAfterPerson extends Error {
      override name = NAME;
    }
    class NamedAfterToken extends Error {
      override name = TOKEN;
    }

    it.each([
      ['an email', new NamedAfterEmail('x')],
      ['a person', new NamedAfterPerson('x')],
      ['a token', new NamedAfterToken('x')],
    ])('logs a custom error named after %s as OtherError', (_label, error) => {
      logger.error({ event: 'failed', errorName: error.name });

      expect(JSON.parse(lines[0]!)).toEqual({
        level: 'error',
        event: 'failed',
        errorName: OTHER_ERROR_NAME,
      });
      expectNoPersonalData();
    });

    it('keeps known error names, including pg (error) and non-Error throws (typeof)', () => {
      for (const name of ['TypeError', 'AppError', 'ConfigError', 'error', 'string', 'null']) {
        logger.error({ event: 'failed', errorName: name });
      }

      expect(lines.map((line) => JSON.parse(line).errorName)).toEqual([
        'TypeError',
        'AppError',
        'ConfigError',
        'error',
        'string',
        'null',
      ]);
    });

    it('is not fooled by near misses of a known name', () => {
      for (const name of ['TypeError ', 'typeerror', `TypeError ${EMAIL}`, 'Error\nforged']) {
        logger.error({ event: 'failed', errorName: name });
      }

      expect(lines.map((line) => JSON.parse(line).errorName)).toEqual(
        Array(4).fill(OTHER_ERROR_NAME),
      );
      expectNoPersonalData();
    });

    it('keeps real config key names', () => {
      logger.error({ event: 'config', configKey: 'APP_ENV' });
      logger.error({ event: 'config', configKey: 'HYPERDRIVE' });

      expect(lines.map((line) => JSON.parse(line).configKey)).toEqual(['APP_ENV', 'HYPERDRIVE']);
    });

    it.each([
      ['a secret value', 'sk_live_51Habc'],
      ['a connection string', 'postgres://user:pass@db.example.com/esweet'],
      ['a person', NAME],
      ['an email', EMAIL],
      ['a lower-case key', 'app_env'],
    ])('drops a configKey holding %s', (_label, value) => {
      logger.error(untyped({ event: 'config', configKey: value }));

      expect(JSON.parse(lines[0]!)).toEqual({ level: 'error', event: 'config' });
      expect(output()).not.toContain(value);
    });

    it('drops non-string values for both', () => {
      logger.error(untyped({ event: 'e', errorName: { name: EMAIL }, configKey: ['APP_ENV'] }));

      expect(JSON.parse(lines[0]!)).toEqual({ level: 'error', event: 'e' });
    });

    it('rejects an unknown configKey at compile time', () => {
      // @ts-expect-error -- configKey only accepts the names in CONFIG_KEYS.
      const fields: LogFields = { event: 'e', configKey: 'SOME_VALUE' };
      logger.error(fields);

      expect(JSON.parse(lines[0]!)).toEqual({ level: 'error', event: 'e' });
    });
  });

  it('rejects unknown keys at compile time', () => {
    // Type test: if `email` ever became an allowed key, this directive would fail typecheck.
    // @ts-expect-error -- `email` is not a loggable field.
    const fields: LogFields = { event: 'e', email: EMAIL };
    logger.info(fields);

    expect(JSON.parse(lines[0]!)).toEqual({ level: 'info', event: 'e' });
  });
});
