/**
 * Structured JSON logs with no personal data (Nigeria Data Protection Act 2023, OWASP Logging).
 *
 * Only the keys below are ever written, and only with a string or number value; everything else
 * is dropped, so a nested object, header, body or error message can't reach the log. As a
 * backstop, any string that looks like an email address or a Nigerian phone number is redacted.
 * errorName and configKey only take values from fixed lists, so they can't carry data at all.
 * The logger never throws.
 */
import { CONFIG_KEYS, type ConfigKey } from './config';

/**
 * Error class names worth seeing in a log. Any other name (a custom class could be named after
 * anything, even an email address) is logged as OTHER_ERROR_NAME. Non-Error throws are named by
 * their typeof.
 */
const KNOWN_ERROR_NAMES: ReadonlySet<string> = new Set([
  // JavaScript and the Workers runtime
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'DOMException',
  // Ours
  'AppError',
  'ConfigError',
  'NonErrorThrown',
  // Libraries: pg names its server errors 'error'; Drizzle and Hono
  'error',
  'DrizzleError',
  'TransactionRollbackError',
  'HTTPException',
  'ZodError',
  // typeof a non-Error throw
  'string',
  'number',
  'bigint',
  'boolean',
  'symbol',
  'undefined',
  'object',
  'function',
  'null',
]);
export const OTHER_ERROR_NAME = 'OtherError';

export type LogFields = {
  event: string;
  requestId?: string;
  method?: string;
  /** The route pattern (e.g. /api/orders/:code), never the raw URL or query string. */
  route?: string;
  status?: number;
  durationMs?: number;
  userId?: string;
  role?: string;
  entityType?: string;
  entityId?: string;
  errorCode?: string;
  /** An error's class name; anything not in KNOWN_ERROR_NAMES is logged as OtherError. */
  errorName?: string;
  driverCode?: string;
  constraint?: string;
  job?: string;
  count?: number;
  /** The name of a missing or invalid configuration key, never its value. */
  configKey?: ConfigKey;
};

const ALLOWED: Record<keyof LogFields, 'string' | 'number'> = {
  event: 'string',
  requestId: 'string',
  method: 'string',
  route: 'string',
  status: 'number',
  durationMs: 'number',
  userId: 'string',
  role: 'string',
  entityType: 'string',
  entityId: 'string',
  errorCode: 'string',
  errorName: 'string',
  driverCode: 'string',
  constraint: 'string',
  job: 'string',
  count: 'number',
  configKey: 'string',
};

const MAX_LENGTH = 200;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
// +234 / 234 / 0, then 7, 8 or 9, then 0 or 1, then 8 digits; spaces or dashes allowed between.
const NIGERIAN_PHONE = /(?:\+?234|\b0)[\s-]?[789][\s-]?[01](?:[\s-]?\d){8}/;
// Any other long run of digits (a phone in another format, a card or account number).
const LONG_DIGITS = /\d{10,}/;
// Request and entity ids are UUIDs; their hex groups can be all digits by chance.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REDACTED = '[redacted]';

const cleanString = (value: string): string => {
  const flat = value.replace(/[\r\n]+/g, ' ').slice(0, MAX_LENGTH);
  if (UUID.test(flat)) return flat;
  return EMAIL.test(flat) || NIGERIAN_PHONE.test(flat) || LONG_DIGITS.test(flat) ? REDACTED : flat;
};

// Fields whose value must come from a fixed list. Checked before any other cleaning.
const FIXED_VALUES: Partial<Record<keyof LogFields, (value: string) => string | undefined>> = {
  errorName: (value) => (KNOWN_ERROR_NAMES.has(value) ? value : OTHER_ERROR_NAME),
  configKey: (value) => ((CONFIG_KEYS as readonly string[]).includes(value) ? value : undefined),
};

const clean = (fields: LogFields): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  for (const key of Object.keys(ALLOWED) as Array<keyof LogFields>) {
    const value: unknown = fields[key];
    const fixed = FIXED_VALUES[key];
    if (fixed) {
      const allowed = typeof value === 'string' ? fixed(value) : undefined;
      if (allowed !== undefined) out[key] = allowed;
      continue;
    }
    if (ALLOWED[key] === 'string' && typeof value === 'string') out[key] = cleanString(value);
    if (ALLOWED[key] === 'number' && typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
};

type Level = 'info' | 'warn' | 'error';

const write = (level: Level, fields: LogFields): void => {
  try {
    const line = JSON.stringify({ level, ...clean(fields) });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  } catch {
    // A logging failure must never break the request.
  }
};

export const logger = {
  info: (fields: LogFields): void => write('info', fields),
  warn: (fields: LogFields): void => write('warn', fields),
  error: (fields: LogFields): void => write('error', fields),
};
