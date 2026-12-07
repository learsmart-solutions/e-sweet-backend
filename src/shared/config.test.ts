import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  allowedOriginsOf,
  appEnvOf,
  authSecretOf,
  databaseUrlOf,
  loadConfig,
  requirePhoneVerifiedOf,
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

describe('allowedOriginsOf', () => {
  it('splits the comma-separated list and trims each origin', () => {
    expect(
      allowedOriginsOf({
        ALLOWED_ORIGINS: ' https://esweet.ng , https://pr-1.esweet-web.pages.dev',
      }),
    ).toEqual(['https://esweet.ng', 'https://pr-1.esweet-web.pages.dev']);
  });

  it.each([
    ['missing', {}],
    ['missing', { ALLOWED_ORIGINS: '' }],
    ['invalid', { ALLOWED_ORIGINS: 'esweet.ng' }],
    ['invalid', { ALLOWED_ORIGINS: 'https://esweet.ng/' }],
    ['invalid', { ALLOWED_ORIGINS: 'https://esweet.ng/api' }],
    ['invalid', { ALLOWED_ORIGINS: '*' }],
  ])('names ALLOWED_ORIGINS as %s for %j', (problem, env) => {
    const error = failure(() => allowedOriginsOf(env));
    expect(error.key).toBe('ALLOWED_ORIGINS');
    expect(error.problem).toBe(problem);
  });
});
