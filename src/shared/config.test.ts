import { describe, expect, it } from 'vitest';
import { ConfigError, appEnvOf, databaseUrlOf, loadConfig } from './config';

const SECRET_URL = 'postgres://app_user:s3cret-pass@db.internal:5432/esweet';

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
  it('reads APP_ENV and the Hyperdrive connection string', () => {
    const env = { APP_ENV: 'staging', HYPERDRIVE: { connectionString: SECRET_URL } };

    expect(loadConfig(env)).toEqual({ appEnv: 'staging', databaseUrl: SECRET_URL });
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
