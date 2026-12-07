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

/** Staff roles at launch. Riders come later, with the rider app. */
export const STAFF_ROLES = ['admin', 'kitchen', 'counter', 'dispatcher'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

const roleCheck = sql.raw(STAFF_ROLES.map((role) => `'${role}'`).join(', '));

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

// ---- Better Auth's tables for staff ----------------------------------------------------------
// Column keys are the field names Better Auth uses; it reads and writes these tables itself.
// Customers get their own set in S6, so a staff session can never be a customer session.

export const staffUsers = pgTable(
  'staff_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** Always stored in lower case (the check below), which is how Better Auth looks it up. */
    email: text('email').notNull().unique('staff_users_email_key'),
    /** Staff emails come from an invite or the admin script, so they count as verified. */
    emailVerified: boolean('email_verified').notNull().default(true),
    image: text('image'),
    role: text('role').$type<StaffRole>().notNull(),
    ...timestamps,
  },
  (table) => [
    check('staff_users_role_check', sql`${table.role} in (${roleCheck})`),
    check('staff_users_email_lower_check', sql`${table.email} = lower(${table.email})`),
  ],
);

export const staffSessions = pgTable(
  'staff_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    token: text('token').notNull().unique('staff_sessions_token_key'),
    userId: uuid('user_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    /** Last request on this session, written at most every 5 minutes; drives the 1 h idle limit. */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [index('staff_sessions_user_id_idx').on(table.userId)],
);

export const staffAccounts = pgTable(
  'staff_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** For the password ("credential") account this is the user's own id. */
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'cascade' }),
    /** The password hash (Argon2id, PHC string). Never on staff_users. */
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
    uniqueIndex('staff_accounts_provider_account_key').on(table.providerId, table.accountId),
    index('staff_accounts_user_id_idx').on(table.userId),
  ],
);

/** Required by Better Auth's schema. Staff sign-in doesn't use it yet. */
export const staffVerifications = pgTable(
  'staff_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [index('staff_verifications_identifier_idx').on(table.identifier)],
);

// ---- Ours ------------------------------------------------------------------------------------

/** Roles an admin may grant by invite. Admins come only from the admin:create script. */
export const INVITABLE_ROLES = ['kitchen', 'counter', 'dispatcher'] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

const invitableCheck = sql.raw(INVITABLE_ROLES.map((role) => `'${role}'`).join(', '));

/**
 * An admin's invite to join as staff. Only the SHA-256 of the token is stored; the token is shown
 * once, to the admin who made it. Usable while not accepted, not revoked and not expired. A new
 * invite to the same email revokes the open one, so each email has at most one open invite.
 */
export const staffInvites = pgTable(
  'staff_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    role: text('role').$type<InvitableRole>().notNull(),
    tokenHash: text('token_hash').notNull().unique('staff_invites_token_hash_key'),
    // RESTRICT: a staff member with invites (sent or accepted) can't be deleted, so history stays.
    invitedBy: uuid('invited_by')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedUserId: uuid('accepted_user_id').references(() => staffUsers.id, {
      onDelete: 'restrict',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('staff_invites_role_check', sql`${table.role} in (${invitableCheck})`),
    check('staff_invites_email_lower_check', sql`${table.email} = lower(${table.email})`),
    check('staff_invites_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
    check(
      'staff_invites_accepted_pair_check',
      sql`(${table.acceptedAt} is null) = (${table.acceptedUserId} is null)`,
    ),
    check(
      'staff_invites_accept_or_revoke_check',
      sql`${table.acceptedAt} is null or ${table.revokedAt} is null`,
    ),
    uniqueIndex('staff_invites_open_email_key')
      .on(table.email)
      .where(sql`${table.acceptedAt} is null and ${table.revokedAt} is null`),
  ],
);

/**
 * Fixed-window counters for failed sign-ins (and, later, customer codes). key is an HMAC-SHA-256
 * keyed with the auth secret, never the raw email or IP. Old windows are overwritten on the next
 * failure.
 */
export const authRateLimits = pgTable(
  'auth_rate_limits',
  {
    bucket: text('bucket').notNull(),
    key: text('key').notNull(),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ name: 'auth_rate_limits_pkey', columns: [table.bucket, table.key] })],
);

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
