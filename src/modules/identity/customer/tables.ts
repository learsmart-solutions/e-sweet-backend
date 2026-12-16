import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

// ---- Better Auth's tables for customers ------------------------------------------------------
// A second, separate set, so a customer session can never be a staff session.

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Better Auth requires it; always empty. Names live in first_name and last_name. */
    name: text('name').notNull().default(''),
    /** Always stored in lower case (the check below), which is how Better Auth looks it up. */
    email: text('email').notNull().unique('users_email_key'),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    /** +234 and ten digits. Unique only once verified (the partial index below). */
    phone: text('phone'),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    /** This customer's own code to share, shaped ABC-12X. */
    referralCode: text('referral_code').notNull().unique('users_referral_code_key'),
    /** Who referred this customer; set once, through PATCH /me. */
    // SET NULL: a referrer deleting their account leaves referred_at, so the code stays used.
    referredByUserId: uuid('referred_by_user_id').references((): AnyPgColumn => users.id, {
      onDelete: 'set null',
    }),
    referredAt: timestamp('referred_at', { withTimezone: true }),
    /** Names from Google, offered to pre-fill the profile screen. Null for email sign-ups. */
    prefillFirstName: text('prefill_first_name'),
    prefillLastName: text('prefill_last_name'),
    ...timestamps,
  },
  (table) => [
    check('users_email_lower_check', sql`${table.email} = lower(${table.email})`),
    check('users_phone_format_check', sql`${table.phone} ~ '^[+]234[789][01][0-9]{8}$'`),
    check(
      'users_referral_code_format_check',
      sql`${table.referralCode} ~ '^[A-Z]{3}-[0-9]{2}[A-Z]$'`,
    ),
    check(
      'users_verified_phone_check',
      sql`${table.phoneVerifiedAt} is null or ${table.phone} is not null`,
    ),
    check(
      'users_referred_pair_check',
      sql`${table.referredAt} is not null or ${table.referredByUserId} is null`,
    ),
    uniqueIndex('users_verified_phone_key')
      .on(table.phone)
      .where(sql`${table.phoneVerifiedAt} is not null`),
  ],
);

export const userSessions = pgTable(
  'user_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    token: text('token').notNull().unique('user_sessions_token_key'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    ...timestamps,
  },
  (table) => [index('user_sessions_user_id_idx').on(table.userId)],
);

export const userAccounts = pgTable(
  'user_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** For the password ("credential") account this is the user's own id; for Google, the sub. */
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The password hash (Argon2id, PHC string). Never on users. */
    password: text('password'),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('user_accounts_provider_account_key').on(table.providerId, table.accountId),
    index('user_accounts_user_id_idx').on(table.userId),
  ],
);

/** Email codes (verify email, reset password), stored as an HMAC, never in plain text. */
export const userVerifications = pgTable(
  'user_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [uniqueIndex('user_verifications_identifier_key').on(table.identifier)],
);

/**
 * Failed customer sign-ins, one row each, for the sliding 15-minute window. key is an HMAC of the
 * email or the IP network, never the raw value. Rows older than the window are never read again.
 */
export const authAttempts = pgTable(
  'auth_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bucket: text('bucket').notNull(),
    key: text('key').notNull(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('auth_attempts_bucket_key_idx').on(table.bucket, table.key, table.attemptedAt)],
);

export const PHONE_CODE_PURPOSES = ['verify_phone'] as const;
export type PhoneCodePurpose = (typeof PHONE_CODE_PURPOSES)[number];

/**
 * SMS codes, at most one live code per customer and purpose. code_hash is an HMAC of the code with
 * the purpose, user and phone, never the code itself; phone is the number the code was sent to,
 * so a code stops working if the profile's phone changes. tries counts every check, so tries sent
 * at once each count.
 */
export const phoneCodes = pgTable(
  'phone_codes',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    phone: text('phone').notNull(),
    codeHash: text('code_hash').notNull(),
    tries: integer('tries').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'phone_codes_pkey', columns: [table.userId, table.purpose] }),
    check('phone_codes_purpose_check', sql`${table.purpose} in ('verify_phone')`),
    check('phone_codes_tries_check', sql`${table.tries} >= 0`),
    index('phone_codes_expires_at_idx').on(table.expiresAt),
  ],
);
