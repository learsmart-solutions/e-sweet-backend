import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  alertConfigOf,
  ownerReportEmailsOf,
  appEnvOf,
  authSecretOf,
  databaseUrlOf,
  loadConfig,
  paystackSecretKeyOf,
  requirePhoneVerifiedOf,
  resendConfigOf,
  sendsRealSmsOf,
  termiiConfigOf,
} from './config';

const SECRET_URL = 'postgres://app_user:s3cret-pass@db.internal:5432/esweet';
// A made-up value of the right length; not a real secret.
const AUTH_SECRET = 'x'.repeat(31) + 'Z';

const failure = (fn: () => unknown): ConfigError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected a ConfigError');
};

describe('config', () => {
  it('reads APP_ENV, the Hyperdrive connection string and the auth secret', () => {
    const env = {
      APP_ENV: 'staging',
      HYPERDRIVE: { connectionString: SECRET_URL },
      BETTER_AUTH_SECRET: AUTH_SECRET,
    };

    expect(loadConfig(env)).toEqual({
      appEnv: 'staging',
      databaseUrl: SECRET_URL,
      authSecret: AUTH_SECRET,
    });
  });

  it.each([
    ['missing', {}],
    ['missing', { BETTER_AUTH_SECRET: '' }],
    ['invalid', { BETTER_AUTH_SECRET: 'x'.repeat(31) }],
    ['invalid', { BETTER_AUTH_SECRET: 32 }],
  ])('names BETTER_AUTH_SECRET as %s, without its value', (problem, env) => {
    const error = failure(() => authSecretOf(env));

    expect(error.key).toBe('BETTER_AUTH_SECRET');
    expect(error.problem).toBe(problem);
    expect(error.message).not.toContain('xxxx');
  });

  it.each([
    ['APP_ENV', 'missing', {}],
    ['APP_ENV', 'missing', { APP_ENV: '' }],
    ['APP_ENV', 'invalid', { APP_ENV: 'Staging' }],
    ['APP_ENV', 'invalid', { APP_ENV: 'prod' }],
    ['APP_ENV', 'invalid', { APP_ENV: 42 }],
  ])('names %s as %s, without its value', (key, problem, env) => {
    const error = failure(() => appEnvOf(env));

    expect(error.key).toBe(key);
    expect(error.problem).toBe(problem);
    expect(error.message).toBe(`Configuration ${key} is ${problem}.`);
  });

  it.each([undefined, null, 'not an object'])('treats an env of %j as missing APP_ENV', (env) => {
    expect(failure(() => appEnvOf(env)).key).toBe('APP_ENV');
  });

  it.each([
    ['missing', {}],
    ['missing', { HYPERDRIVE: {} }],
    ['missing', { HYPERDRIVE: { connectionString: '' } }],
    ['invalid', { HYPERDRIVE: { connectionString: 5432 } }],
  ])('names HYPERDRIVE as %s', (problem, env) => {
    const error = failure(() => databaseUrlOf(env));

    expect(error.key).toBe('HYPERDRIVE');
    expect(error.problem).toBe(problem);
  });

  it('never puts a value in the error, even when another key is the one missing', () => {
    const error = failure(() => loadConfig({ HYPERDRIVE: { connectionString: SECRET_URL } }));

    expect(error.key).toBe('APP_ENV');
    expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toMatch(
      /s3cret|app_user|db\.internal/,
    );
  });
});

describe('requirePhoneVerifiedOf (business setting, default off)', () => {
  it('is false when not set, and reads "true" and "false"', () => {
    expect(requirePhoneVerifiedOf({})).toBe(false);
    expect(requirePhoneVerifiedOf({ REQUIRE_PHONE_VERIFIED: 'false' })).toBe(false);
    expect(requirePhoneVerifiedOf({ REQUIRE_PHONE_VERIFIED: 'true' })).toBe(true);
  });

  it.each(['yes', '1', 'TRUE ', ''])('refuses %j as invalid rather than guessing', (value) => {
    const error = failure(() => requirePhoneVerifiedOf({ REQUIRE_PHONE_VERIFIED: value }));
    expect(error.key).toBe('REQUIRE_PHONE_VERIFIED');
    expect(error.problem).toBe('invalid');
  });
});

describe('resendConfigOf', () => {
  // Made-up values; not a real key.
  const RESEND_KEY = 're_not_a_real_key';
  const full = {
    RESEND_API_KEY: RESEND_KEY,
    EMAIL_FROM: "e'sweet <codes@esweet.test>",
    EMAIL_REPLY_TO: 'support@esweet.test',
  };

  it('reads the key, the From address and the Reply-To address', () => {
    expect(resendConfigOf(full)).toEqual({
      apiKey: RESEND_KEY,
      from: "e'sweet <codes@esweet.test>",
      replyTo: 'support@esweet.test',
    });
  });

  it.each(['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO'] as const)(
    'names %s when it is missing or empty, without any value in the error',
    (key) => {
      for (const value of [undefined, '']) {
        const error = failure(() => resendConfigOf({ ...full, [key]: value }));
        expect(error.key).toBe(key);
        expect(error.problem).toBe('missing');
        expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain(
          RESEND_KEY,
        );
      }
    },
  );

  it.each(['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO'] as const)(
    'refuses a %s that is not a string',
    (key) => {
      const error = failure(() => resendConfigOf({ ...full, [key]: 42 }));
      expect(error.key).toBe(key);
      expect(error.problem).toBe('invalid');
    },
  );
});

describe('alertConfigOf', () => {
  it('reads ALERT_EMAIL and tags alert subjects with the environment outside production', () => {
    const vars = { ALERT_EMAIL: 'alerts@esweet.test' };
    expect(alertConfigOf({ ...vars, APP_ENV: 'production' })).toEqual({
      alertEmail: 'alerts@esweet.test',
      subjectTag: '',
    });
    expect(alertConfigOf({ ...vars, APP_ENV: 'staging' }).subjectTag).toBe('[staging] ');
    expect(alertConfigOf({ ...vars, APP_ENV: 'preview' }).subjectTag).toBe('[preview] ');
  });

  it('names ALERT_EMAIL when it is missing, empty or not a string', () => {
    for (const [value, problem] of [
      [undefined, 'missing'],
      ['', 'missing'],
      [42, 'invalid'],
    ] as const) {
      const error = failure(() => alertConfigOf({ ALERT_EMAIL: value, APP_ENV: 'staging' }));
      expect(error.key).toBe('ALERT_EMAIL');
      expect(error.problem).toBe(problem);
    }
  });
});

describe('ownerReportEmailsOf', () => {
  it('reads OWNER_REPORT_EMAIL as a comma-separated list, trimming spaces', () => {
    expect(ownerReportEmailsOf({ OWNER_REPORT_EMAIL: 'owner@esweet.test' })).toEqual([
      'owner@esweet.test',
    ]);
    expect(
      ownerReportEmailsOf({ OWNER_REPORT_EMAIL: ' owner@esweet.test, partner@esweet.test ,' }),
    ).toEqual(['owner@esweet.test', 'partner@esweet.test']);
  });

  it('names OWNER_REPORT_EMAIL when it is missing, empty, not a string or not addresses', () => {
    for (const [value, problem] of [
      [undefined, 'missing'],
      ['', 'missing'],
      [' , ', 'missing'],
      [42, 'invalid'],
      ['owner@esweet.test, not-an-address', 'invalid'],
    ] as const) {
      const error = failure(() => ownerReportEmailsOf({ OWNER_REPORT_EMAIL: value }));
      expect(error.key).toBe('OWNER_REPORT_EMAIL');
      expect(error.problem).toBe(problem);
    }
  });
});

describe('paystackSecretKeyOf', () => {
  // Made-up values of the right shape; not real keys.
  const TEST_KEY = `sk_test_${'a'.repeat(40)}`;
  const LIVE_KEY = `sk_live_${'b'.repeat(40)}`;

  it('reads a test key outside production and a live key in production', () => {
    for (const appEnv of ['local', 'preview', 'staging']) {
      expect(paystackSecretKeyOf({ APP_ENV: appEnv, PAYSTACK_SECRET_KEY: TEST_KEY })).toBe(
        TEST_KEY,
      );
    }
    expect(paystackSecretKeyOf({ APP_ENV: 'production', PAYSTACK_SECRET_KEY: LIVE_KEY })).toBe(
      LIVE_KEY,
    );
  });

  it('is missing when not set or empty', () => {
    for (const value of [undefined, '']) {
      const error = failure(() =>
        paystackSecretKeyOf({ APP_ENV: 'staging', PAYSTACK_SECRET_KEY: value }),
      );
      expect(error).toMatchObject({ key: 'PAYSTACK_SECRET_KEY', problem: 'missing' });
    }
  });

  it('refuses the wrong key for the environment, or one of another shape, never echoing it', () => {
    for (const appEnv of ['local', 'preview', 'staging']) {
      const error = failure(() =>
        paystackSecretKeyOf({ APP_ENV: appEnv, PAYSTACK_SECRET_KEY: LIVE_KEY }),
      );
      expect(error).toMatchObject({ key: 'PAYSTACK_SECRET_KEY', problem: 'invalid' });
      expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain(
        LIVE_KEY,
      );
    }
    expect(
      failure(() => paystackSecretKeyOf({ APP_ENV: 'production', PAYSTACK_SECRET_KEY: TEST_KEY })),
    ).toMatchObject({ key: 'PAYSTACK_SECRET_KEY', problem: 'invalid' });
    for (const value of [`pk_test_${'c'.repeat(40)}`, 'sk_test_short', 'whsec_abc', 42]) {
      const error = failure(() =>
        paystackSecretKeyOf({ APP_ENV: 'staging', PAYSTACK_SECRET_KEY: value }),
      );
      expect(error).toMatchObject({ key: 'PAYSTACK_SECRET_KEY', problem: 'invalid' });
    }
  });
});

describe('sendsRealSmsOf', () => {
  it('sends texts only on staging and production; local and preview log the code', () => {
    expect(sendsRealSmsOf({ APP_ENV: 'local' })).toBe(false);
    expect(sendsRealSmsOf({ APP_ENV: 'preview' })).toBe(false);
    expect(sendsRealSmsOf({ APP_ENV: 'staging' })).toBe(true);
    expect(sendsRealSmsOf({ APP_ENV: 'production' })).toBe(true);
  });
});

describe('termiiConfigOf', () => {
  const full = {
    TERMII_API_KEY: 'test-key-not-real',
    TERMII_SENDER_ID: 'eSweet',
    TERMII_BASE_URL: 'https://api.ng.termii.com',
  };

  it('reads the key, the sender ID and the base URL', () => {
    expect(termiiConfigOf(full)).toEqual({
      apiKey: 'test-key-not-real',
      senderId: 'eSweet',
      baseUrl: 'https://api.ng.termii.com',
    });
  });

  it.each([
    ['TERMII_API_KEY', undefined, 'missing'],
    ['TERMII_API_KEY', '', 'missing'],
    ['TERMII_API_KEY', 42, 'invalid'],
    ['TERMII_SENDER_ID', undefined, 'missing'],
    ['TERMII_SENDER_ID', 'ab', 'invalid'],
    ['TERMII_SENDER_ID', 'TooLongSender', 'invalid'],
    ['TERMII_BASE_URL', '', 'missing'],
    ['TERMII_BASE_URL', 'http://api.ng.termii.com', 'invalid'],
    ['TERMII_BASE_URL', 'https://api.ng.termii.com/api', 'invalid'],
  ] as const)('names %s when it is %j (%s), never its value', (key, value, problem) => {
    const error = failure(() => termiiConfigOf({ ...full, [key]: value }));
    expect(error.key).toBe(key);
    expect(error.problem).toBe(problem);
    expect(error.message).not.toContain('test-key-not-real');
  });
});
