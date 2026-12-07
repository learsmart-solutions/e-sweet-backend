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
export const CONFIG_KEYS = [
  'APP_ENV',
  'HYPERDRIVE',
  'BETTER_AUTH_SECRET',
  'ALLOWED_ORIGINS',
  'REQUIRE_PHONE_VERIFIED',
  'GOOGLE_CLIENT_ID',
  'RESEND_API_KEY',
  'EMAIL_FROM',
] as const;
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

/**
 * The exact origins allowed to send POST, PUT, PATCH and DELETE: the site and one stable preview
 * alias per environment, comma-separated. Each must be a bare origin (scheme, host, optional
 * port; no path, no trailing slash). Missing or malformed throws, so writes fail closed.
 */
export const allowedOriginsOf = (env: unknown): string[] => {
  const value = read(env, 'ALLOWED_ORIGINS');
  if (value === undefined || value === '') throw new ConfigError('ALLOWED_ORIGINS', 'missing');
  if (typeof value !== 'string') throw new ConfigError('ALLOWED_ORIGINS', 'invalid');
  const origins = value.split(',').map((part) => part.trim());
  for (const origin of origins) {
    if (!isBareOrigin(origin)) throw new ConfigError('ALLOWED_ORIGINS', 'invalid');
  }
  return origins;
};

const isBareOrigin = (value: string): boolean => {
  if (!/^https?:\/\//.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
};

/**
 * Whether checkout and addresses need a verified phone (not just a phone). A business rule under
 * review: off unless set to exactly "true". Anything but "true" or "false" throws.
 */
export const requirePhoneVerifiedOf = (env: unknown): boolean => {
  const value = read(env, 'REQUIRE_PHONE_VERIFIED');
  if (value === undefined) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new ConfigError('REQUIRE_PHONE_VERIFIED', 'invalid');
};

/** The Google OAuth client ID (public, not a secret): the audience every ID token must name. */
export const googleClientIdOf = (env: unknown): string => {
  const value = read(env, 'GOOGLE_CLIENT_ID');
  if (value === undefined || value === '') throw new ConfigError('GOOGLE_CLIENT_ID', 'missing');
  if (typeof value !== 'string') throw new ConfigError('GOOGLE_CLIENT_ID', 'invalid');
  return value;
};

/** Resend's API key (a secret) and the From address for code emails. */
export const resendConfigOf = (env: unknown): { apiKey: string; from: string } => {
  const apiKey = read(env, 'RESEND_API_KEY');
  if (apiKey === undefined || apiKey === '') throw new ConfigError('RESEND_API_KEY', 'missing');
  if (typeof apiKey !== 'string') throw new ConfigError('RESEND_API_KEY', 'invalid');
  const from = read(env, 'EMAIL_FROM');
  if (from === undefined || from === '') throw new ConfigError('EMAIL_FROM', 'missing');
  if (typeof from !== 'string') throw new ConfigError('EMAIL_FROM', 'invalid');
  return { apiKey, from };
};
