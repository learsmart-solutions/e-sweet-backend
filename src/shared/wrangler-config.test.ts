import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  alertConfigOf,
  appEnvOf,
  googleClientIdOf,
  requirePhoneVerifiedOf,
  type ConfigKey,
} from './config';

/**
 * Where each key the Worker reads comes from on a deployment. `satisfies` makes a new key in
 * CONFIG_KEYS fail typecheck until it is placed here, and the tests below then check that every
 * environment in wrangler.jsonc provides it.
 */
const SOURCES = {
  APP_ENV: 'var',
  HYPERDRIVE: 'binding',
  BETTER_AUTH_SECRET: 'secret',
  REQUIRE_PHONE_VERIFIED: 'var',
  GOOGLE_CLIENT_ID: 'var',
  RESEND_API_KEY: 'secret',
  EMAIL_FROM: 'var',
  EMAIL_REPLY_TO: 'var',
  ALERT_EMAIL: 'var',
  OWNER_REPORT_EMAIL: 'var',
  PAYSTACK_SECRET_KEY: 'secret',
} as const satisfies Record<ConfigKey, 'var' | 'secret' | 'binding'>;

const keysFrom = (source: 'var' | 'secret' | 'binding') =>
  (Object.keys(SOURCES) as ConfigKey[]).filter((key) => SOURCES[key] === source);

type Environment = {
  vars?: Record<string, unknown>;
  secrets?: { required?: string[] };
  hyperdrive?: { binding: string; id: string }[];
};

const parsed = ts.parseConfigFileTextToJson(
  'wrangler.jsonc',
  readFileSync('wrangler.jsonc', 'utf8'),
);
if (parsed.error) throw new Error('wrangler.jsonc does not parse');
const config = parsed.config as { env: Record<string, Environment> };

const DEPLOYED = ['preview', 'staging', 'production'] as const;
/** Still waiting for its domain: values may be <PLACEHOLDERS> there, nowhere else. */
const MAY_HOLD_PLACEHOLDERS = new Set(['production']);
const isPlaceholder = (value: string) => /^<.*>$/.test(value);

describe('wrangler.jsonc gives every deployed environment what the Worker reads', () => {
  it('has exactly the deployed environments', () => {
    expect(Object.keys(config.env).sort()).toEqual([...DEPLOYED].sort());
  });

  describe.each(DEPLOYED)('%s', (name) => {
    const env = config.env[name]!;
    const vars = env.vars ?? {};

    it.each(keysFrom('var'))('sets the var %s', (key) => {
      const value = vars[key];
      expect(typeof value, `${key} in env.${name}.vars`).toBe('string');
      expect(value, `${key} in env.${name}.vars`).not.toBe('');
      if (!MAY_HOLD_PLACEHOLDERS.has(name)) {
        expect(isPlaceholder(value as string), `${key} in env.${name} is a placeholder`).toBe(
          false,
        );
      }
    });

    it('vars that are set are valid', () => {
      expect(appEnvOf(vars)).toBe(name);
      requirePhoneVerifiedOf(vars);
      const google = googleClientIdOf(vars);
      if (!isPlaceholder(google)) expect(google).toMatch(/\.apps\.googleusercontent\.com$/);
      const from = vars.EMAIL_FROM as string;
      if (!isPlaceholder(from)) expect(from).toContain('@');
      const replyTo = vars.EMAIL_REPLY_TO as string;
      if (!isPlaceholder(replyTo)) expect(replyTo).toContain('@');
      expect(alertConfigOf(vars).alertEmail).toContain('@');
    });

    it.each(keysFrom('secret'))('requires the secret %s', (key) => {
      expect(env.secrets?.required ?? []).toContain(key);
    });

    it('binds HYPERDRIVE', () => {
      expect(env.hyperdrive?.map((h) => h.binding)).toEqual(['HYPERDRIVE']);
    });
  });
});
