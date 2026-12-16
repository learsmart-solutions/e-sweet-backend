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
  'REQUIRE_PHONE_VERIFIED',
  'GOOGLE_CLIENT_ID',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'EMAIL_REPLY_TO',
  'ALERT_EMAIL',
  'OWNER_REPORT_EMAIL',
  'PAYSTACK_SECRET_KEY',
  'TERMII_API_KEY',
  'TERMII_SENDER_ID',
  'TERMII_BASE_URL',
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

/** Resend's API key (a secret), and the From and Reply-To addresses for code emails. */
export const resendConfigOf = (env: unknown): { apiKey: string; from: string; replyTo: string } => {
  const apiKey = read(env, 'RESEND_API_KEY');
  if (apiKey === undefined || apiKey === '') throw new ConfigError('RESEND_API_KEY', 'missing');
  if (typeof apiKey !== 'string') throw new ConfigError('RESEND_API_KEY', 'invalid');
  const from = read(env, 'EMAIL_FROM');
  if (from === undefined || from === '') throw new ConfigError('EMAIL_FROM', 'missing');
  if (typeof from !== 'string') throw new ConfigError('EMAIL_FROM', 'invalid');
  const replyTo = read(env, 'EMAIL_REPLY_TO');
  if (replyTo === undefined || replyTo === '') throw new ConfigError('EMAIL_REPLY_TO', 'missing');
  if (typeof replyTo !== 'string') throw new ConfigError('EMAIL_REPLY_TO', 'invalid');
  return { apiKey, from, replyTo };
};

/** A plain address check: something@something.something, no spaces. */
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/**
 * Who gets the owner's daily report (OWNER_REPORT_EMAIL): one address or several, comma-separated.
 */
export const ownerReportEmailsOf = (env: unknown): string[] => {
  const value = read(env, 'OWNER_REPORT_EMAIL');
  if (value !== undefined && typeof value !== 'string') {
    throw new ConfigError('OWNER_REPORT_EMAIL', 'invalid');
  }
  const emails = (value ?? '')
    .split(',')
    .map((email) => email.trim())
    .filter((email) => email !== '');
  if (emails.length === 0) throw new ConfigError('OWNER_REPORT_EMAIL', 'missing');
  if (!emails.every((email) => EMAIL.test(email))) {
    throw new ConfigError('OWNER_REPORT_EMAIL', 'invalid');
  }
  return emails;
};

/**
 * Where payment alerts go (ALERT_EMAIL: support@ in production, a team inbox elsewhere), and the
 * tag their subject starts with outside production ("[staging] "), so a test payment never reads
 * like a real refund.
 */
export const alertConfigOf = (env: unknown): { alertEmail: string; subjectTag: string } => {
  const alertEmail = read(env, 'ALERT_EMAIL');
  if (alertEmail === undefined || alertEmail === '')
    throw new ConfigError('ALERT_EMAIL', 'missing');
  if (typeof alertEmail !== 'string') throw new ConfigError('ALERT_EMAIL', 'invalid');
  const appEnv = appEnvOf(env);
  return { alertEmail, subjectTag: appEnv === 'production' ? '' : `[${appEnv}] ` };
};

// sk_test_ or sk_live_ and the key itself (40 characters today).
const PAYSTACK_SECRET_KEY = /^sk_(test|live)_[A-Za-z0-9]{20,}$/;

/**
 * Paystack's secret key: calls the API and checks webhook signatures. A live key is refused
 * anywhere but production, and a test key in production (it would take test-card payments as
 * real), so a key in the wrong environment fails loudly instead of moving money.
 */
export const paystackSecretKeyOf = (env: unknown): string => {
  const value = read(env, 'PAYSTACK_SECRET_KEY');
  if (value === undefined || value === '') {
    throw new ConfigError('PAYSTACK_SECRET_KEY', 'missing');
  }
  const match = typeof value === 'string' ? PAYSTACK_SECRET_KEY.exec(value) : null;
  if (!match) throw new ConfigError('PAYSTACK_SECRET_KEY', 'invalid');
  const live = match[1] === 'live';
  if (live !== (appEnvOf(env) === 'production')) {
    throw new ConfigError('PAYSTACK_SECRET_KEY', 'invalid');
  }
  return value as string;
};

/**
 * Whether SMS codes really go out. Local and preview only log the code (no Termii key needed
 * there); staging and production send through Termii.
 */
export const sendsRealSmsOf = (env: unknown): boolean => {
  const appEnv = appEnvOf(env);
  return appEnv === 'staging' || appEnv === 'production';
};

/**
 * Termii's API key (a secret), the sender ID texts come from, and the account's API base URL
 * (Termii shows it on the dashboard), as https://host with no path.
 */
export const termiiConfigOf = (
  env: unknown,
): { apiKey: string; senderId: string; baseUrl: string } => {
  const apiKey = read(env, 'TERMII_API_KEY');
  if (apiKey === undefined || apiKey === '') throw new ConfigError('TERMII_API_KEY', 'missing');
  if (typeof apiKey !== 'string') throw new ConfigError('TERMII_API_KEY', 'invalid');
  const senderId = read(env, 'TERMII_SENDER_ID');
  if (senderId === undefined || senderId === '') {
    throw new ConfigError('TERMII_SENDER_ID', 'missing');
  }
  // Termii's limits: 3 to 11 letters or digits.
  if (typeof senderId !== 'string' || !/^[A-Za-z0-9-]{3,11}$/.test(senderId)) {
    throw new ConfigError('TERMII_SENDER_ID', 'invalid');
  }
  const baseUrl = read(env, 'TERMII_BASE_URL');
  if (baseUrl === undefined || baseUrl === '') throw new ConfigError('TERMII_BASE_URL', 'missing');
  if (typeof baseUrl !== 'string' || !/^https:\/\/[a-z0-9.-]+$/i.test(baseUrl)) {
    throw new ConfigError('TERMII_BASE_URL', 'invalid');
  }
  return { apiKey, senderId, baseUrl };
};
