import { isAPIError } from 'better-auth/api';
import type { Db } from '../../../shared/db';
import { AppError, errorFacts } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { withTx, type Executor } from '../../../shared/tx';
import { CODE_MINUTES, CODE_TRIES, createCustomerAuth } from './auth';
import {
  claimResetToken,
  clearLoginFailures,
  countInWindow,
  deleteCode,
  deleteCodesFor,
  deleteExpiredCodes,
  deleteExpiredCustomerCounters,
  deleteResetToken,
  deleteUnverifiedAccount,
  deleteWindow,
  findAccountByEmail,
  findCustomer,
  findReferrer,
  forgiveLogin,
  insertCustomerWithPassword,
  lockAccountByEmail,
  phoneVerifiedElsewhere,
  reserveLoginAttempt,
  setPrefill,
  swapResetCodeForToken,
  updateCustomer,
  type CustomerRow,
  type ProfileChange,
  type WindowCheck,
} from './repo';
import type { EmailCodePurpose, EmailSender } from './email';
import type { GoogleClaims, GoogleIdTokenVerifier } from './google';
import type { StartStep } from './schemas';
import { rateLimitNetwork } from '../common/network';
import { hashPassword } from '../common/password';
import { normaliseNigerianPhone } from './phone';
import { profileStatus, type ProfileRules, type ProfileStatus } from './profile';
import { newReferralCode, normaliseReferralCode } from './referral';
import { deriveSecret, hashToken, keyedHash, newInviteToken } from '../common/tokens';

/** The signed-in customer, as middleware puts it on the request. */
export type Customer = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
};

/** What every customer auth call needs. */
export type CustomerContext = {
  db: Db;
  secret: string;
  /** This request's own origin: the site or a preview alias. */
  baseURL: string;
  rules: ProfileRules;
};

/** The parts of the request auth looks at. ip is CF-Connecting-IP. */
export type RequestFacts = { ip: string; headers: Headers };

export const RESEND_SECONDS = 45;
const HOUR = 60 * 60;
const HOURLY_LIMITS = { email: 5, ip: 20 } as const;
/**
 * Email-first sign-in: every sign-in starts here once, and many customers on mobile data share an
 * IP network, so the per-IP cap is looser than the code routes'.
 */
export const START_LIMITS = { email: 20, ip: 60 } as const;
/** Code checks (verify-email, verify-reset-code and reset-password together) per IP network an hour. */
const CODE_CHECKS_PER_IP = 30;
const VERIFY_OTP = 'email-verification';
const RESET_OTP = 'forget-password';

type CodeAction = 'signup' | 'resend' | 'forgot';

/**
 * HMACs of the email, the IP network and the two together (pair), under a key derived for customer
 * counters.
 */
const counterKeys = async (secret: string, email: string, ip: string) => {
  const key = await deriveSecret(secret, 'customer-counters');
  const network = rateLimitNetwork(ip);
  return {
    email: await keyedHash(key, `email:${email}`),
    ip: await keyedHash(key, `ip:${network}`),
    pair: await keyedHash(key, `pair:${network}|${email}`),
  };
};

const authFor = async (
  ctx: CustomerContext,
  google?: { clientId: string; idToken: string; claims: GoogleClaims },
) =>
  createCustomerAuth(ctx.db, {
    secret: ctx.secret,
    baseURL: ctx.baseURL,
    codeKey: await deriveSecret(ctx.secret, 'customer-codes'),
    google,
  });

/** Counts each check, then refuses with the longest wait if any is over its limit. */
const enforce = async (db: Db, checks: WindowCheck[]): Promise<void> => {
  const waits: number[] = [];
  for (const check of checks) {
    const result = await countInWindow(db, check);
    if (result.over) waits.push(result.retryAfter);
  }
  if (waits.length > 0) throw new AppError('RATE_LIMITED', { retryAfter: Math.max(...waits) });
};

/**
 * What the sign-up cookie holds: an HMAC of the unverified account's id. Signing up again makes a
 * new account with a new id, so a token stands for one account and the password chosen with it.
 */
const signupTokenFor = async (secret: string, userId: string): Promise<string> =>
  keyedHash(await deriveSecret(secret, 'customer-signup'), userId);

/** Hands the route a sign-up token to set as a cookie, also when the request then fails. */
export type GiveSignupToken = (token: string) => void;

/** SIGN_UP_AGAIN unless the token is for this account; an unknown email gets the same answer. */
const requireSignupToken = async (
  secret: string,
  account: { id: string } | undefined,
  token: string | undefined,
): Promise<void> => {
  // Hashed before comparing, so timing says nothing about the expected token.
  const matches =
    account !== undefined &&
    token !== undefined &&
    (await hashToken(token)) === (await hashToken(await signupTokenFor(secret, account.id)));
  if (!matches) throw new AppError('SIGN_UP_AGAIN');
};

/** At most 5 per email and 20 per IP an hour, for each of sign-up, resend and forgot-password. */
const hourlyCaps = (db: Db, action: CodeAction, keys: { email: string; ip: string }) =>
  enforce(db, [
    {
      bucket: `customer_${action}_email`,
      key: keys.email,
      limit: HOURLY_LIMITS.email,
      windowSeconds: HOUR,
    },
    { bucket: `customer_${action}_ip`, key: keys.ip, limit: HOURLY_LIMITS.ip, windowSeconds: HOUR },
  ]);

/** One code per email every 45 seconds, for each purpose; unknown emails wait the same. */
const codeWait = (db: Db, purpose: EmailCodePurpose, emailKey: string) =>
  enforce(db, [
    {
      bucket: `customer_code_wait_${purpose}`,
      key: emailKey,
      limit: 1,
      windowSeconds: RESEND_SECONDS,
    },
  ]);

const triesCheck = (purpose: EmailCodePurpose, emailKey: string): WindowCheck => ({
  bucket: `customer_code_tries_${purpose}`,
  key: emailKey,
  limit: CODE_TRIES,
  windowSeconds: CODE_MINUTES * 60,
});

const otpType = (purpose: EmailCodePurpose) =>
  purpose === 'verify_email' ? VERIFY_OTP : RESET_OTP;

/**
 * Makes a new code (replacing any live one for this purpose), starts its 3 tries afresh, then
 * emails it. Throws DEPENDENCY_UNAVAILABLE if the email provider fails; the code stays and can be
 * resent after the wait.
 */
const issueAndSendCode = async (
  ctx: CustomerContext,
  sender: EmailSender,
  input: { email: string; emailKey: string; purpose: EmailCodePurpose },
): Promise<void> => {
  const auth = await authFor(ctx);
  const code = await auth.api.createVerificationOTP({
    body: {
      email: input.email,
      type: otpType(input.purpose),
    },
  });
  await deleteWindow(ctx.db, triesCheck(input.purpose, input.emailKey).bucket, input.emailKey);
  try {
    await sender.sendCode({
      to: input.email,
      code,
      purpose: input.purpose,
      expiresInMinutes: CODE_MINUTES,
    });
  } catch (error) {
    logger.error({
      event: 'email_code_send_failed',
      errorCode: 'DEPENDENCY_UNAVAILABLE',
      ...errorFacts(error),
    });
    throw new AppError('DEPENDENCY_UNAVAILABLE');
  }
};

/**
 * Where saying "the email provider failed" would reveal that an account exists (resend and
 * forgot-password), the failure is logged and the answer stays the usual 200.
 */
const sendQuietly = async (send: () => Promise<void>): Promise<void> => {
  try {
    await send();
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'DEPENDENCY_UNAVAILABLE')) throw error;
  }
};

const codeSent = (status: 'verification_required' | 'code_sent') => ({
  status,
  resendAvailableInSeconds: RESEND_SECONDS,
});

// ---- Sign-up and email codes ------------------------------------------------------------------

/**
 * Creates an unverified account and emails a 6-digit code; no session until the code is entered.
 * EMAIL_TAKEN for a verified account that has a password, USE_GOOGLE for one that signs in with
 * Google only. Login and POST /auth/start also say whether an email is registered; the hourly caps
 * stop bulk checking.
 * Signing up again for an email nobody verified replaces that account, password included.
 * giveToken gets the token this browser needs to finish, before the email is sent: if sending
 * fails, a resent code still works.
 * email and password must already be validated (SignupBody).
 */
export const signUp = async (
  ctx: CustomerContext,
  req: RequestFacts,
  sender: EmailSender,
  input: { email: string; password: string },
  giveToken: GiveSignupToken,
) => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  await hourlyCaps(ctx.db, 'signup', keys);

  const existing = await findAccountByEmail(ctx.db, input.email);
  if (existing?.emailVerified) {
    if (existing.hasGoogle && !existing.hasPassword) throw new AppError('USE_GOOGLE');
    throw new AppError('EMAIL_TAKEN', { field: 'email' });
  }
  await codeWait(ctx.db, 'verify_email', keys.email);

  // Hash before the transaction opens: it is the slow part and touches no rows.
  const passwordHash = await hashPassword(input.password);
  const created = await withTx(
    ctx.db,
    async (tx) => {
      const locked = await lockAccountByEmail(tx, input.email);
      if (locked?.emailVerified) throw new AppError('EMAIL_TAKEN', { field: 'email' });
      if (locked) await deleteUnverifiedAccount(tx, locked.id, input.email);
      return insertCustomerWithPassword(tx, {
        email: input.email,
        passwordHash,
        referralCode: newReferralCode(),
      });
    },
    { constraints: { users_email_key: { code: 'EMAIL_TAKEN', field: 'email' } } },
  );
  giveToken(await signupTokenFor(ctx.secret, created.id));

  await issueAndSendCode(ctx, sender, {
    email: input.email,
    emailKey: keys.email,
    purpose: 'verify_email',
  });
  return codeSent('verification_required');
};

/** Sends a new code to an unverified password account; the same answer for any other email. */
export const resendCode = async (
  ctx: CustomerContext,
  req: RequestFacts,
  sender: EmailSender,
  input: { email: string },
) => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  await hourlyCaps(ctx.db, 'resend', keys);
  await codeWait(ctx.db, 'verify_email', keys.email);

  const existing = await findAccountByEmail(ctx.db, input.email);
  if (existing && !existing.emailVerified && existing.hasPassword) {
    await sendQuietly(() =>
      issueAndSendCode(ctx, sender, {
        email: input.email,
        emailKey: keys.email,
        purpose: 'verify_email',
      }),
    );
  }
  return codeSent('code_sent');
};

/**
 * First the IP cap: at most 30 code checks an hour per IP network, verify and reset together, so
 * one IP can't guess three times at many addresses. Over it, RATE_LIMITED before the email's tries
 * are touched, so the owner's code is neither tried nor cancelled. The same goes for allowed, which
 * throws if this request may not try the code at all.
 * Then counts this try before the code is checked, so tries sent at once each count: the 4th and
 * later are CODE_LOCKED without a check, and a wrong 3rd try cancels the code. Better Auth's own
 * check is atomic, so the right code sent twice at once works once.
 */
const checkCode = async <T>(
  ctx: CustomerContext,
  req: RequestFacts,
  input: { email: string; purpose: EmailCodePurpose },
  check: () => Promise<T>,
  allowed?: () => Promise<void>,
): Promise<T> => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  await enforce(ctx.db, [
    {
      bucket: 'customer_code_check_ip',
      key: keys.ip,
      limit: CODE_CHECKS_PER_IP,
      windowSeconds: HOUR,
    },
  ]);
  await allowed?.();
  const emailKey = keys.email;
  const tries = await countInWindow(ctx.db, triesCheck(input.purpose, emailKey));
  const lock = async () => {
    await deleteCode(ctx.db, otpType(input.purpose), input.email);
    return new AppError('CODE_LOCKED', { field: 'code' });
  };
  if (tries.over) throw await lock();

  try {
    const result = await check();
    await deleteWindow(ctx.db, triesCheck(input.purpose, emailKey).bucket, emailKey);
    return result;
  } catch (error) {
    if (!isAPIError(error)) throw error;
    const code = (error.body as { code?: string } | undefined)?.code;
    if (code === 'OTP_EXPIRED') throw new AppError('CODE_EXPIRED', { field: 'code' });
    if (code === 'TOO_MANY_ATTEMPTS') throw await lock();
    if (tries.count >= CODE_TRIES) throw await lock();
    throw new AppError('CODE_INVALID', { field: 'code' });
  }
};

/**
 * The right code verifies the email and signs in (30-day cookie). The code proves who owns the
 * email, not who chose the password, so it also needs the token this account's sign-up (or a login
 * with its password) gave: without it SIGN_UP_AGAIN, whatever the code, and no try is used.
 */
export const verifyEmail = async (
  ctx: CustomerContext,
  req: RequestFacts,
  input: { email: string; code: string; signupToken: string | undefined },
): Promise<{ userId: string; setCookies: string[] }> => {
  const { headers, response } = await checkCode(
    ctx,
    req,
    { email: input.email, purpose: 'verify_email' },
    async () => {
      // Checked again with the account locked, so a sign-up at the same moment can't swap the
      // account between the code being accepted and the email being marked verified.
      const outcome = await withTx(ctx.db, async (tx) => {
        await requireSignupToken(
          ctx.secret,
          await lockAccountByEmail(tx, input.email),
          input.signupToken,
        );
        const auth = await authFor({ ...ctx, db: tx });
        try {
          const verified = await auth.api.verifyEmailOTP({
            body: { email: input.email, otp: input.code },
            headers: req.headers,
            returnHeaders: true,
          });
          return { verified };
        } catch (error) {
          // A refused code is an answer, not a failure: commit what Better Auth recorded.
          if (isAPIError(error)) return { refused: error };
          throw error;
        }
      });
      if (outcome.refused) throw outcome.refused;
      return outcome.verified;
    },
    async () =>
      requireSignupToken(
        ctx.secret,
        await findAccountByEmail(ctx.db, input.email),
        input.signupToken,
      ),
  );
  return { userId: response.user.id, setCookies: headers.getSetCookie() };
};

// ---- Password sign-in --------------------------------------------------------------------------

/**
 * Email and password sign-in. In a sliding 15-minute window (LOGIN_LIMITS), at most 10 attempts are
 * checked per email from one network, 20 per network and 100 per email, each counted before the
 * password is (a refused request adds nothing, so the window slides). Unknown email and wrong
 * password get the same answer; a Google-only account gets USE_GOOGLE; the right password on an
 * unverified email gets EMAIL_NOT_VERIFIED, and giveToken the token to finish that sign-up from
 * this browser.
 */
export const logIn = async (
  ctx: CustomerContext,
  req: RequestFacts,
  input: { email: string; password: string },
  giveToken: GiveSignupToken,
): Promise<{ userId: string; setCookies: string[] }> => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  const reservation = await withTx(ctx.db, (tx) => reserveLoginAttempt(tx, keys));
  if (!reservation.allowed) {
    logger.warn({ event: 'customer_sign_in_rate_limited', errorCode: 'RATE_LIMITED' });
    throw new AppError('RATE_LIMITED', { retryAfter: reservation.retryAfter });
  }

  const existing = await findAccountByEmail(ctx.db, input.email);
  if (existing?.hasGoogle && !existing.hasPassword) {
    logger.warn({ event: 'customer_sign_in_failed', errorCode: 'USE_GOOGLE' });
    throw new AppError('USE_GOOGLE');
  }

  const auth = await authFor(ctx);
  try {
    const { headers, response } = await auth.api.signInEmail({
      body: { email: input.email, password: input.password },
      headers: req.headers,
      returnHeaders: true,
    });
    await forgiveLogin(ctx.db, {
      pairKey: keys.pair,
      sharedAttemptIds: reservation.sharedAttemptIds,
    });
    // The body also carries the session token: dropped here, it travels only in the cookie.
    return { userId: response.user.id, setCookies: headers.getSetCookie() };
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 403) {
      // The id read before the password check: if the account was replaced since, this token is
      // for the old one and finishes nothing.
      if (existing) giveToken(await signupTokenFor(ctx.secret, existing.id));
      throw new AppError('EMAIL_NOT_VERIFIED');
    }
    if (isAPIError(error) && error.statusCode === 401) {
      logger.warn({ event: 'customer_sign_in_failed', errorCode: 'INVALID_CREDENTIALS' });
      throw new AppError('INVALID_CREDENTIALS');
    }
    throw error;
  }
};

// ---- Google ------------------------------------------------------------------------------------

/**
 * Google sign-in with an ID token. Refused (INVALID_ID_TOKEN, nothing created) unless Google
 * vouches for the token and has verified the email. The same Google account is the same customer;
 * a verified account with this email is linked. An account nobody verified is removed first, so
 * whoever set its password never gets in. A new account gets Google's names as prefill.
 */
export const googleSignIn = async (
  ctx: CustomerContext,
  req: RequestFacts,
  google: { clientId: string; verify: GoogleIdTokenVerifier },
  input: { idToken: string },
): Promise<{ userId: string; setCookies: string[] }> => {
  const verified = await google.verify(input.idToken).catch(() => null);
  if (!verified?.emailVerified) throw new AppError('INVALID_ID_TOKEN');
  const claims = { ...verified, email: verified.email.trim().toLowerCase() };

  const isNew = await withTx(ctx.db, async (tx) => {
    const locked = await lockAccountByEmail(tx, claims.email);
    if (locked && !locked.emailVerified) {
      await deleteUnverifiedAccount(tx, locked.id, claims.email);
      return true;
    }
    return !locked;
  });

  const auth = await authFor(ctx, { clientId: google.clientId, idToken: input.idToken, claims });
  try {
    const { headers, response } = await auth.api.signInSocial({
      body: { provider: 'google', idToken: { token: input.idToken } },
      headers: req.headers,
      returnHeaders: true,
    });
    const user = (response as { user?: { id: string; email: string } }).user;
    if (!user) throw new AppError('INVALID_ID_TOKEN');
    if (isNew && user.email === claims.email) {
      await setPrefill(ctx.db, user.id, {
        firstName: claims.givenName,
        lastName: claims.familyName,
      });
    }
    return { userId: user.id, setCookies: headers.getSetCookie() };
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 401) throw new AppError('INVALID_ID_TOKEN');
    throw error;
  }
};

// ---- Email-first sign-in ------------------------------------------------------------------------

/**
 * Which screen comes after the email: create a password, enter it, or use Google. This says
 * whether an email has an account, which sign-up and login already reveal (issue #23); its own
 * hourly caps stop bulk checking. Writes only counters.
 */
export const startSignIn = async (
  ctx: CustomerContext,
  req: RequestFacts,
  input: { email: string },
): Promise<{ next: StartStep }> => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  await enforce(ctx.db, [
    {
      bucket: 'customer_start_email',
      key: keys.email,
      limit: START_LIMITS.email,
      windowSeconds: HOUR,
    },
    { bucket: 'customer_start_ip', key: keys.ip, limit: START_LIMITS.ip, windowSeconds: HOUR },
  ]);
  const account = await findAccountByEmail(ctx.db, input.email);
  if (!account || !account.emailVerified) return { next: 'create_password' };
  if (account.hasPassword) return { next: 'enter_password' };
  return { next: account.hasGoogle ? 'use_google' : 'create_password' };
};

// ---- Password reset ----------------------------------------------------------------------------

/** Emails a reset code to a password account; the same answer for any other email. */
export const forgotPassword = async (
  ctx: CustomerContext,
  req: RequestFacts,
  sender: EmailSender,
  input: { email: string },
) => {
  const keys = await counterKeys(ctx.secret, input.email, req.ip);
  await hourlyCaps(ctx.db, 'forgot', keys);
  await codeWait(ctx.db, 'reset_password', keys.email);

  // A new code replaces whatever the last one led to, token included.
  await deleteResetToken(ctx.db, input.email);
  const existing = await findAccountByEmail(ctx.db, input.email);
  if (existing?.hasPassword) {
    await sendQuietly(() =>
      issueAndSendCode(ctx, sender, {
        email: input.email,
        emailKey: keys.email,
        purpose: 'reset_password',
      }),
    );
  }
  return codeSent('code_sent');
};

/** How long a reset token from verify-reset-code lasts. */
export const RESET_TOKEN_SECONDS = 10 * 60;

/**
 * Checks a reset code by itself, with the same tries and IP cap as reset-password (an unknown
 * email is CODE_INVALID). The right code is used up and swapped for a one-time token for this
 * email; of two requests with it at once, one gets the token and the other CODE_INVALID.
 */
export const verifyResetCode = async (
  ctx: CustomerContext,
  req: RequestFacts,
  input: { email: string; code: string },
): Promise<{ resetToken: string; expiresInSeconds: number }> => {
  const auth = await authFor(ctx);
  await checkCode(ctx, req, { email: input.email, purpose: 'reset_password' }, () =>
    auth.api.checkVerificationOTP({
      body: { email: input.email, type: RESET_OTP, otp: input.code },
    }),
  );
  const { token, tokenHash } = await newInviteToken();
  const swapped = await withTx(ctx.db, (tx) =>
    swapResetCodeForToken(tx, { email: input.email, tokenHash, seconds: RESET_TOKEN_SECONDS }),
  );
  if (!swapped) throw new AppError('CODE_INVALID', { field: 'code' });
  return { resetToken: token, expiresInSeconds: RESET_TOKEN_SECONDS };
};

/**
 * Sets the new password and ends every session, with a token from verify-reset-code or (until the
 * site moves to tokens) the emailed code. newPassword already validated.
 */
export const resetPassword = async (
  ctx: CustomerContext,
  req: RequestFacts,
  /** Exactly one of resetToken and code (the route's schema makes sure). */
  input: { email: string; newPassword: string; resetToken?: string; code?: string },
): Promise<{ status: 'password_reset' }> => {
  const auth = await authFor(ctx);
  if (input.resetToken !== undefined) {
    if (!(await claimResetToken(ctx.db, input.email, await hashToken(input.resetToken)))) {
      throw new AppError('RESET_TOKEN_INVALID', { field: 'resetToken' });
    }
    // The token stands for a checked code: a fresh one lets Better Auth set the password and end
    // the sessions exactly as the one-step reset does.
    const otp = await auth.api.createVerificationOTP({
      body: { email: input.email, type: RESET_OTP },
    });
    try {
      await auth.api.resetPasswordEmailOTP({
        body: { email: input.email, otp, password: input.newPassword },
      });
    } catch (error) {
      // The account went away in between: nothing to reset.
      await deleteCode(ctx.db, RESET_OTP, input.email);
      if (isAPIError(error)) throw new AppError('RESET_TOKEN_INVALID', { field: 'resetToken' });
      throw error;
    }
  } else {
    const code = input.code;
    if (code === undefined) throw new AppError('VALIDATION_ERROR', { field: 'code' });
    await checkCode(ctx, req, { email: input.email, purpose: 'reset_password' }, () =>
      auth.api.resetPasswordEmailOTP({
        body: { email: input.email, otp: code, password: input.newPassword },
      }),
    );
  }
  // Whoever holds the code owns the email: earlier failed sign-ins no longer count against it.
  await clearLoginFailures(ctx.db, await counterKeys(ctx.secret, input.email, req.ip));
  await deleteCodesFor(ctx.db, input.email);
  return { status: 'password_reset' };
};

// ---- Sessions ----------------------------------------------------------------------------------

/** Ends the session on the server and clears the cookie. Fine to call with no session. */
export const logOut = async (ctx: CustomerContext, headers: Headers): Promise<string[]> => {
  const auth = await authFor(ctx);
  const result = await auth.api.signOut({ headers, returnHeaders: true });
  return result.headers.getSetCookie();
};

/**
 * The customer behind the session cookie, or null. A session used after a day is pushed to 30
 * days from now; setCookies then carries the renewed cookie.
 */
export const authenticateCustomer = async (
  ctx: CustomerContext,
  headers: Headers,
): Promise<{ customer: Customer; setCookies: string[] } | null> => {
  const auth = await authFor(ctx);
  const result = await auth.api.getSession({ headers, returnHeaders: true });
  if (!result.response) return null;
  const row = await findCustomer(ctx.db, result.response.user.id);
  if (!row) return null;
  return { customer: toCustomer(row), setCookies: result.headers.getSetCookie() };
};

const toCustomer = (row: CustomerRow): Customer => ({
  id: row.id,
  email: row.email,
  firstName: row.firstName,
  lastName: row.lastName,
  phone: row.phone,
  phoneVerifiedAt: row.phoneVerifiedAt,
});

// ---- Profile -----------------------------------------------------------------------------------

export type CustomerView = {
  id: string;
  email: string;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  phoneVerified: boolean;
  providers: ('password' | 'google')[];
  referralCodeSet: boolean;
  prefill: { firstName: string | null; lastName: string | null } | null;
  profile: ProfileStatus;
};

const PROVIDER_NAMES: Record<string, 'password' | 'google'> = {
  credential: 'password',
  google: 'google',
};

const toView = (row: CustomerRow, rules: ProfileRules): CustomerView => ({
  id: row.id,
  email: row.email,
  emailVerified: row.emailVerified,
  firstName: row.firstName,
  lastName: row.lastName,
  phone: row.phone,
  phoneVerified: row.phoneVerifiedAt !== null,
  providers: (['credential', 'google'] as const)
    .filter((id) => row.providers.includes(id))
    .map((id) => PROVIDER_NAMES[id]!),
  referralCodeSet: row.referredAt !== null,
  prefill:
    row.prefillFirstName === null && row.prefillLastName === null
      ? null
      : { firstName: row.prefillFirstName, lastName: row.prefillLastName },
  profile: profileStatus(row, rules),
});

export const getCustomerView = async (ctx: CustomerContext, id: string): Promise<CustomerView> => {
  const row = await findCustomer(ctx.db, id);
  if (!row) throw new AppError('UNAUTHENTICATED');
  return toView(row, ctx.rules);
};

export type ProfilePatch = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  referralCode?: string;
};

/**
 * Sets names, phone and the referral code, all or nothing. The phone is stored as +234...; a new
 * number is not verified, and one verified on another account is PHONE_TAKEN. The referral code
 * must be another customer's (REFERRAL_CODE_INVALID) and can be set once (REFERRAL_CODE_LOCKED).
 * Names must already be validated (MePatchBody).
 */
export const updateProfile = async (
  ctx: CustomerContext,
  id: string,
  patch: ProfilePatch,
): Promise<CustomerView> => {
  const row = await withTx(
    ctx.db,
    async (tx) => {
      const current = await findCustomer(tx, id, { lock: true });
      if (!current) throw new AppError('UNAUTHENTICATED');
      const change: ProfileChange = {};
      if (patch.firstName !== undefined) change.firstName = patch.firstName;
      if (patch.lastName !== undefined) change.lastName = patch.lastName;

      if (patch.phone !== undefined) {
        const phone = normaliseNigerianPhone(patch.phone);
        if (!phone) throw new AppError('INVALID_PHONE', { field: 'phone' });
        if (phone !== current.phone) {
          if (await phoneVerifiedElsewhere(tx, phone, id)) {
            throw new AppError('PHONE_TAKEN', { field: 'phone' });
          }
          change.phone = phone;
          change.phoneVerifiedAt = null;
        }
      }

      if (patch.referralCode !== undefined) {
        if (current.referredAt !== null) {
          throw new AppError('REFERRAL_CODE_LOCKED', { field: 'referralCode' });
        }
        const code = normaliseReferralCode(patch.referralCode);
        const referrer = code === null ? undefined : await findReferrer(tx, code);
        if (!referrer || referrer.id === id) {
          throw new AppError('REFERRAL_CODE_INVALID', { field: 'referralCode' });
        }
        change.referredByUserId = referrer.id;
      }

      if (Object.keys(change).length > 0) await updateCustomer(tx, id, change);
      return (await findCustomer(tx, id))!;
    },
    { constraints: { users_verified_phone_key: { code: 'PHONE_TAKEN', field: 'phone' } } },
  );
  return toView(row, ctx.rules);
};

/** Sign-in attempts past the 15-minute window. Safe to run at any time, or twice. */
export const cleanUpCustomerCounters = (db: Db): Promise<number> =>
  deleteExpiredCustomerCounters(db);

/** Daily job: email codes and reset tokens past their expiry. */
export const cleanUpExpiredCodes = (db: Db): Promise<number> => deleteExpiredCodes(db);

/** A customer's email address, for sending them order emails; undefined if the account is gone. */
export const customerEmailOf = async (exec: Executor, id: string): Promise<string | undefined> =>
  (await findCustomer(exec, id))?.email;
