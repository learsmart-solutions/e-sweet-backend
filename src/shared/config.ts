/**
 * Reads the Worker's configuration from its env. A missing or invalid key throws a ConfigError
 * that names the key and never its value, so a misconfigured deployment fails loudly.
 */

export const APP_ENVS = ['local', 'preview', 'staging', 'production'] as const;
export type AppEnvName = (typeof APP_ENVS)[number];

export type Config = {
  appEnv: AppEnvName;
  /** Hyperdrive's connection string; the only way Worker code reaches the database. */
  databaseUrl: string;
  /** Signs staff session cookies and keys the sign-in counters. At least 32 characters. */
  authSecret: string;
};

/** Every key the Worker reads. Also the only values the logger accepts for configKey. */
export const CONFIG_KEYS = ['APP_ENV', 'HYPERDRIVE', 'BETTER_AUTH_SECRET'] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(
    readonly key: ConfigKey,
    readonly problem: 'missing' | 'invalid',
  ) {
    super(`Configuration ${key} is ${problem}.`);
  }
}

const read = (env: unknown, key: string): unknown =>
  typeof env === 'object' && env !== null ? (env as Record<string, unknown>)[key] : undefined;

export const appEnvOf = (env: unknown): AppEnvName => {
  const value = read(env, 'APP_ENV');
  if (value === undefined || value === '') throw new ConfigError('APP_ENV', 'missing');
  if (typeof value !== 'string' || !(APP_ENVS as readonly string[]).includes(value)) {
    throw new ConfigError('APP_ENV', 'invalid');
  }
  return value as AppEnvName;
};

export const databaseUrlOf = (env: unknown): string => {
  const value = read(read(env, 'HYPERDRIVE'), 'connectionString');
  if (value === undefined || value === '') throw new ConfigError('HYPERDRIVE', 'missing');
  if (typeof value !== 'string') throw new ConfigError('HYPERDRIVE', 'invalid');
  return value;
};

const MIN_SECRET_LENGTH = 32;

export const authSecretOf = (env: unknown): string => {
  const value = read(env, 'BETTER_AUTH_SECRET');
  if (value === undefined || value === '') throw new ConfigError('BETTER_AUTH_SECRET', 'missing');
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) {
    throw new ConfigError('BETTER_AUTH_SECRET', 'invalid');
  }
  return value;
};

/** The whole configuration; throws on the first missing or invalid key. */
export const loadConfig = (env: unknown): Config => ({
  appEnv: appEnvOf(env),
  databaseUrl: databaseUrlOf(env),
  authSecret: authSecretOf(env),
});
