import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../../shared/tx';
import { authAttempts, userAccounts, users, userVerifications } from './tables';

// ---- Fixed windows (auth_rate_limits): code waits, hourly caps, code tries ---------------------

export type WindowCheck = { bucket: string; key: string; limit: number; windowSeconds: number };
export type WindowResult = { count: number; retryAfter: number; over: boolean };

/**
 * Counts one use against a fixed window and returns the new count. One atomic upsert, so requests
 * sent at once each get their own count. A window older than windowSeconds starts again at 1.
 * retryAfter is the seconds left in the window (timed by the database clock).
 */
export const countInWindow = async (exec: Executor, check: WindowCheck): Promise<WindowResult> => {
  const window = sql`make_interval(secs => ${check.windowSeconds})`;
  const { rows } = await exec.execute<{ count: number; retry_after: number }>(sql`
    insert into auth_rate_limits as r (bucket, key, window_started_at, count)
    values (${check.bucket}, ${check.key}, now(), 1)
    on conflict (bucket, key) do update set
      count = case when r.window_started_at <= now() - ${window} then 1 else r.count + 1 end,
      window_started_at =
        case when r.window_started_at <= now() - ${window} then now() else r.window_started_at end
    returning count,
      greatest(1, ceil(extract(epoch from (window_started_at + ${window} - now()))))::int
        as retry_after`);
  const row = rows[0]!;
  return { count: row.count, retryAfter: row.retry_after, over: row.count > check.limit };
};

export const deleteWindow = async (exec: Executor, bucket: string, key: string): Promise<void> => {
  await exec.execute(sql`delete from auth_rate_limits where bucket = ${bucket} and key = ${key}`);
};

// ---- Sliding window (auth_attempts): customer sign-in -----------------------------------------

/**
 * Failures allowed in 15 minutes. pair: one email from one network, so a stranger's wrong passwords
 * block only the stranger. ip: one network, across emails. email: one email across all networks,
 * which slows guessing spread over many of them; high, because reaching it locks the owner out too.
 */
export const LOGIN_LIMITS = { pair: 10, ip: 20, email: 100, windowMinutes: 15 } as const;
export const LOGIN_PAIR_BUCKET = 'customer_login_pair';
export const LOGIN_EMAIL_BUCKET = 'customer_login_email';
export const LOGIN_IP_BUCKET = 'customer_login_ip';
const LOGIN_WINDOW = sql.raw(`interval '${LOGIN_LIMITS.windowMinutes} minutes'`);

export type LoginKeys = { pair: string; email: string; ip: string };
/** The attempt's own rows on the shared counters, given back if the sign-in succeeds. */
export type LoginReservation =
  { allowed: true; sharedAttemptIds: string[] } | { allowed: false; retryAfter: number };

/**
 * Reserves one sign-in attempt before the password is checked. Refused when any of the three
 * counters is at its limit for the last 15 minutes; a refused request adds nothing, so the window
 * keeps sliding and a blocked network can't use up the email's limit. Advisory locks on the email
 * (which covers the pair) and the IP serialise requests for the same ones, so 25 sent at once
 * still get exactly 10 password checks. Locks are taken email first, then IP, always in that order
 * (no deadlock).
 */
export const reserveLoginAttempt = async (tx: Tx, keys: LoginKeys): Promise<LoginReservation> => {
  const emailLock = `${LOGIN_EMAIL_BUCKET}:${keys.email}`;
  const ipLock = `${LOGIN_IP_BUCKET}:${keys.ip}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${emailLock}, 0))`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ipLock}, 0))`);

  const { rows } = await tx.execute<{ bucket: string; count: number; retry_after: number }>(sql`
    select bucket, count(*)::int as count,
      greatest(1, ceil(extract(epoch from (min(attempted_at) + ${LOGIN_WINDOW} - now()))))::int
        as retry_after
      from auth_attempts
     where ((bucket = ${LOGIN_PAIR_BUCKET} and key = ${keys.pair})
         or (bucket = ${LOGIN_EMAIL_BUCKET} and key = ${keys.email})
         or (bucket = ${LOGIN_IP_BUCKET} and key = ${keys.ip}))
       and attempted_at > now() - ${LOGIN_WINDOW}
     group by bucket`);
  const limits: Record<string, number> = {
    [LOGIN_PAIR_BUCKET]: LOGIN_LIMITS.pair,
    [LOGIN_EMAIL_BUCKET]: LOGIN_LIMITS.email,
    [LOGIN_IP_BUCKET]: LOGIN_LIMITS.ip,
  };
  const waits = rows
    .filter((row) => row.count >= limits[row.bucket]!)
    .map((row) => row.retry_after);
  if (waits.length > 0) return { allowed: false, retryAfter: Math.max(...waits) };

  const inserted = await tx.execute<{ id: string; bucket: string }>(sql`
    insert into auth_attempts (bucket, key)
    values (${LOGIN_PAIR_BUCKET}, ${keys.pair}), (${LOGIN_EMAIL_BUCKET}, ${keys.email}),
      (${LOGIN_IP_BUCKET}, ${keys.ip})
    returning id, bucket`);
  const shared = inserted.rows.filter((row) => row.bucket !== LOGIN_PAIR_BUCKET);
  return { allowed: true, sharedAttemptIds: shared.map((row) => row.id) };
};

/**
 * After a password reset proved who owns the email: forgets its failures from this network, and
 * its count across all networks. Other networks stay blocked.
 */
export const clearLoginFailures = async (
  exec: Executor,
  keys: Pick<LoginKeys, 'pair' | 'email'>,
): Promise<void> => {
  await exec.execute(sql`
    delete from auth_attempts
     where (bucket = ${LOGIN_PAIR_BUCKET} and key = ${keys.pair})
        or (bucket = ${LOGIN_EMAIL_BUCKET} and key = ${keys.email})`);
};

/**
 * A successful sign-in clears the email's failures from this network and gives back its own
 * attempt on the shared counters. Failures from other networks keep counting.
 */
export const forgiveLogin = async (
  exec: Executor,
  input: { pairKey: string; sharedAttemptIds: string[] },
): Promise<void> => {
  await exec.execute(
    sql`delete from auth_attempts where bucket = ${LOGIN_PAIR_BUCKET} and key = ${input.pairKey}`,
  );
  await exec.delete(authAttempts).where(inArray(authAttempts.id, input.sharedAttemptIds));
};

/**
 * Attempts and windows that can never count again (the longest customer window is an hour). Safe
 * to run at any time, or twice.
 */
export const deleteExpiredCustomerCounters = async (exec: Executor): Promise<number> => {
  const attempts = await exec.execute(
    sql`delete from auth_attempts where attempted_at <= now() - ${LOGIN_WINDOW}`,
  );
  const windows = await exec.execute(sql`
    delete from auth_rate_limits
     where starts_with(bucket, 'customer_') and window_started_at <= now() - interval '1 hour'`);
  return (attempts.rowCount ?? 0) + (windows.rowCount ?? 0);
};

// ---- Users -------------------------------------------------------------------------------------

export type AccountFacts = {
  id: string;
  emailVerified: boolean;
  hasPassword: boolean;
  hasGoogle: boolean;
};

/** The account for an email (already normalised), with the ways it signs in, or undefined. */
export const findAccountByEmail = async (
  exec: Executor,
  email: string,
): Promise<AccountFacts | undefined> => {
  const { rows } = await exec.execute<{
    id: string;
    email_verified: boolean;
    has_password: boolean;
    has_google: boolean;
  }>(sql`
    select u.id, u.email_verified,
      exists (select 1 from user_accounts a where a.user_id = u.id and a.provider_id = 'credential')
        as has_password,
      exists (select 1 from user_accounts a where a.user_id = u.id and a.provider_id = 'google')
        as has_google
      from users u where u.email = ${email}`);
  const row = rows[0];
  return row
    ? {
        id: row.id,
        emailVerified: row.email_verified,
        hasPassword: row.has_password,
        hasGoogle: row.has_google,
      }
    : undefined;
};

/** Locks the account row for an email, if there is one, for the rest of the transaction. */
export const lockAccountByEmail = async (
  tx: Tx,
  email: string,
): Promise<{ id: string; emailVerified: boolean } | undefined> => {
  const rows = await tx
    .select({ id: users.id, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, email))
    .for('update');
  return rows[0];
};

/** Removes a never-verified account (its sessions and sign-in methods go with it) and its codes. */
export const deleteUnverifiedAccount = async (tx: Tx, id: string, email: string): Promise<void> => {
  await tx.delete(users).where(and(eq(users.id, id), eq(users.emailVerified, false)));
  await deleteCodesFor(tx, email);
};

/** Every email code (Better Auth names them `<type>-otp-<email>`) and reset token for an address. */
export const deleteCodesFor = async (exec: Executor, email: string): Promise<void> => {
  await exec
    .delete(userVerifications)
    .where(
      inArray(userVerifications.identifier, [
        `email-verification-otp-${email}`,
        `forget-password-otp-${email}`,
        resetTokenId(email),
      ]),
    );
};

// ---- Reset tokens (verify-reset-code), next to the codes in user_verifications ---------------

/** One live reset token per email, kept beside Better Auth's codes; value is its SHA-256. */
const resetTokenId = (email: string) => `reset-token-${email}`;

/**
 * Uses up the email's reset code and stores the token in its place, expiring by the database
 * clock. False if the code was already gone (another request used it first): one code, one token.
 */
export const swapResetCodeForToken = async (
  tx: Tx,
  input: { email: string; tokenHash: string; seconds: number },
): Promise<boolean> => {
  const used = await tx
    .delete(userVerifications)
    .where(eq(userVerifications.identifier, `forget-password-otp-${input.email}`))
    .returning({ id: userVerifications.id });
  if (used.length === 0) return false;
  await tx
    .insert(userVerifications)
    .values({
      identifier: resetTokenId(input.email),
      value: input.tokenHash,
      expiresAt: sql`now() + make_interval(secs => ${input.seconds})`,
    })
    .onConflictDoUpdate({
      target: userVerifications.identifier,
      set: {
        value: input.tokenHash,
        expiresAt: sql`now() + make_interval(secs => ${input.seconds})`,
        updatedAt: sql`now()`,
      },
    });
  return true;
};

/**
 * Takes the token if it is this email's, unexpired and unused: one conditional delete, so of two
 * requests at once only one gets it. A wrong token leaves the right one in place.
 */
export const claimResetToken = async (
  exec: Executor,
  email: string,
  tokenHash: string,
): Promise<boolean> => {
  const claimed = await exec
    .delete(userVerifications)
    .where(
      and(
        eq(userVerifications.identifier, resetTokenId(email)),
        eq(userVerifications.value, tokenHash),
        sql`${userVerifications.expiresAt} > now()`,
      ),
    )
    .returning({ id: userVerifications.id });
  return claimed.length > 0;
};

export const deleteResetToken = async (exec: Executor, email: string): Promise<void> => {
  await exec.delete(userVerifications).where(eq(userVerifications.identifier, resetTokenId(email)));
};

/** Codes and reset tokens past their expiry: they can never be used. Safe to run twice. */
export const deleteExpiredCodes = async (exec: Executor): Promise<number> => {
  const { rowCount } = await exec.execute(
    sql`delete from user_verifications where expires_at <= now()`,
  );
  return rowCount ?? 0;
};

/** One code: `type` is Better Auth's OTP type (email-verification, forget-password). */
export const deleteCode = async (exec: Executor, type: string, email: string): Promise<void> => {
  await exec
    .delete(userVerifications)
    .where(eq(userVerifications.identifier, `${type}-otp-${email}`));
};

/** A new unverified customer with a password ("credential") account, as Better Auth writes them. */
export const insertCustomerWithPassword = async (
  tx: Tx,
  input: { email: string; passwordHash: string; referralCode: string },
): Promise<{ id: string }> => {
  const [user] = await tx
    .insert(users)
    .values({ email: input.email, referralCode: input.referralCode })
    .returning({ id: users.id });
  await tx.insert(userAccounts).values({
    userId: user!.id,
    accountId: user!.id,
    providerId: 'credential',
    password: input.passwordHash,
  });
  return user!;
};

export type CustomerRow = {
  id: string;
  email: string;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
  referralCode: string;
  referredAt: Date | null;
  prefillFirstName: string | null;
  prefillLastName: string | null;
  providers: string[];
};

const customerColumns = {
  id: users.id,
  email: users.email,
  emailVerified: users.emailVerified,
  firstName: users.firstName,
  lastName: users.lastName,
  phone: users.phone,
  phoneVerifiedAt: users.phoneVerifiedAt,
  referralCode: users.referralCode,
  referredAt: users.referredAt,
  prefillFirstName: users.prefillFirstName,
  prefillLastName: users.prefillLastName,
};

/** The customer with their sign-in providers, or undefined. lock: hold the row until commit. */
export const findCustomer = async (
  exec: Executor,
  id: string,
  options: { lock?: boolean } = {},
): Promise<CustomerRow | undefined> => {
  const query = exec.select(customerColumns).from(users).where(eq(users.id, id));
  const rows = options.lock ? await query.for('update') : await query;
  const row = rows[0];
  if (!row) return undefined;
  const accounts = await exec
    .select({ providerId: userAccounts.providerId })
    .from(userAccounts)
    .where(eq(userAccounts.userId, id));
  return { ...row, providers: accounts.map((account) => account.providerId) };
};

export type ProfileChange = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  /** Set with phone when the number changes: a new number is not verified. */
  phoneVerifiedAt?: null;
  referredByUserId?: string;
};

export const updateCustomer = async (tx: Tx, id: string, change: ProfileChange): Promise<void> => {
  await tx
    .update(users)
    .set({
      ...change,
      ...(change.referredByUserId ? { referredAt: sql`now()` } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(users.id, id));
};

/** Google's names, offered on the profile screen, for an account Google just created. */
export const setPrefill = async (
  exec: Executor,
  id: string,
  prefill: { firstName: string | null; lastName: string | null },
): Promise<void> => {
  await exec
    .update(users)
    .set({ prefillFirstName: prefill.firstName, prefillLastName: prefill.lastName })
    .where(eq(users.id, id));
};

/** The customer whose own referral code this is (already normalised), or undefined. */
export const findReferrer = async (
  exec: Executor,
  code: string,
): Promise<{ id: string } | undefined> => {
  const rows = await exec
    .select({ id: users.id })
    .from(users)
    .where(eq(users.referralCode, code))
    .limit(1);
  return rows[0];
};

/** True if another account has verified this phone. */
export const phoneVerifiedElsewhere = async (
  exec: Executor,
  phone: string,
  userId: string,
): Promise<boolean> => {
  const rows = await exec
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.phone, phone), isNotNull(users.phoneVerifiedAt), ne(users.id, userId)))
    .limit(1);
  return rows.length > 0;
};
