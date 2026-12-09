import type { z } from '@hono/zod-openapi';
import { isAPIError } from 'better-auth/api';
import { record } from '../../audit';
import type { Db } from '../../../shared/db';
import { AppError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { withTx, type Executor } from '../../../shared/tx';
import { createStaffAuth } from './auth';
import { hashPassword } from '../common/password';
import {
  SIGN_IN_LIMITS,
  countSignInAttempt,
  deleteExpiredSignInWindows,
  deleteSession,
  findStaffNames,
  findUsableInvite,
  lockUsableInvite,
  markInviteAccepted,
  forgiveSignIn,
  insertInvite,
  insertStaffWithPassword,
  revokeOpenInvite,
  sessionActivity,
  staffEmailExists,
  touchSession,
} from './repo';
import { emailSchema, passwordSchema } from '../common/schemas';
import { rateLimitNetwork } from '../common/network';
import { INVITABLE_ROLES, type InvitableRole, type StaffRole } from './tables';
import { deriveSecret, hashToken, keyedHash, newInviteToken } from '../common/tokens';

export type Staff = { id: string; name: string; email: string; role: StaffRole };

/** What every staff auth call needs: the request's database, the auth secret and our origin. */
export type AuthContext = { db: Db; secret: string; baseURL: string };

const toStaff = (user: { id: string; name: string; email: string; role?: unknown }): Staff => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role as StaffRole,
});

/** HMACs under a key derived for the counters; IPv6 is counted per /64. */
const counterKeys = async (secret: string, email: string, ip: string) => {
  const key = await deriveSecret(secret, 'sign-in-counters');
  return {
    email: await keyedHash(key, `email:${email}`),
    ip: await keyedHash(key, `ip:${rateLimitNetwork(ip)}`),
  };
};

/**
 * Email and password sign-in. Unknown email and wrong password get the same answer. Every attempt
 * is counted before the password is checked (so concurrent requests can't slip past the limit),
 * and a blocked attempt costs no hash CPU. email must already be normalised (emailSchema).
 */
export const signIn = async (
  ctx: AuthContext,
  input: { email: string; password: string; ip: string; headers: Headers },
): Promise<{ staff: Staff; setCookies: string[] }> => {
  const keys = await counterKeys(ctx.secret, input.email, input.ip);
  const attempts = await countSignInAttempt(ctx.db, keys);
  if (attempts.email > SIGN_IN_LIMITS.email || attempts.ip > SIGN_IN_LIMITS.ip) {
    logger.warn({ event: 'staff_sign_in_rate_limited', errorCode: 'RATE_LIMITED' });
    throw new AppError('RATE_LIMITED');
  }

  const auth = createStaffAuth(ctx.db, ctx);
  try {
    const { headers, response } = await auth.api.signInEmail({
      body: { email: input.email, password: input.password },
      headers: input.headers,
      returnHeaders: true,
    });
    await forgiveSignIn(ctx.db, keys);
    // The response also carries the session token: it is dropped here and travels only in the
    // httpOnly cookie.
    return { staff: toStaff(response.user), setCookies: headers.getSetCookie() };
  } catch (error) {
    // The attempt is already counted; a wrong password just keeps it.
    if (isAPIError(error) && error.statusCode === 401) {
      logger.warn({ event: 'staff_sign_in_failed', errorCode: 'INVALID_CREDENTIALS' });
      throw new AppError('INVALID_CREDENTIALS');
    }
    throw error;
  }
};

/** Ends the session on the server and clears the cookie. Fine to call with no session. */
export const signOut = async (ctx: AuthContext, headers: Headers): Promise<string[]> => {
  const auth = createStaffAuth(ctx.db, ctx);
  const result = await auth.api.signOut({ headers, returnHeaders: true });
  return result.headers.getSetCookie();
};

/**
 * The staff member behind the session cookie, or null: no cookie, a bad signature, past the 12 h
 * end, or idle for more than an hour (then the session is deleted).
 */
export const authenticate = async (ctx: AuthContext, headers: Headers): Promise<Staff | null> => {
  const auth = createStaffAuth(ctx.db, ctx);
  const result = await auth.api.getSession({ headers });
  if (!result) return null;

  const activity = await sessionActivity(ctx.db, result.session.id);
  if (!activity?.active) {
    await deleteSession(ctx.db, result.session.id);
    return null;
  }
  if (activity.stale) await touchSession(ctx.db, result.session.id);
  return toStaff(result.user);
};

/** Full names of staff members by id, for showing who did what (e.g. the counter totals). */
export const staffNames = (db: Executor, ids: readonly string[]): Promise<Map<string, string>> =>
  findStaffNames(db, ids);

/** Deletes sign-in counters whose window has ended. Safe to run at any time, or twice. */
export const cleanUpSignInCounters = (db: Db): Promise<number> => deleteExpiredSignInWindows(db);

export type NewAdmin = { email: string; name: string; password: string };

const parse = <S extends z.ZodType>(schema: S, value: unknown, field: string): z.output<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError('VALIDATION_ERROR', { field, message: result.error.issues[0]?.message });
  }
  return result.data;
};

/**
 * Creates an admin with a password, and its audit row, in one transaction. Used only by the
 * admin:create script; there is no endpoint for it. EMAIL_TAKEN if the email is already staff.
 */
export const createAdmin = async (db: Db, input: NewAdmin): Promise<{ id: string }> => {
  const email = parse(emailSchema, input.email, 'email');
  const password = parse(passwordSchema, input.password, 'password');
  const name = input.name.trim();
  if (!name) throw new AppError('VALIDATION_ERROR', { field: 'name' });

  // Hash before the transaction opens: it is the slow part and touches no rows.
  const passwordHash = await hashPassword(password);
  return withTx(
    db,
    async (tx) => {
      const user = await insertStaffWithPassword(tx, { email, name, role: 'admin', passwordHash });
      await record(tx, {
        actor: { type: 'system', name: 'admin-script' },
        action: 'staff_user.created',
        entity: { type: 'staff_user', id: user.id },
        after: { email, name, role: 'admin' },
      });
      return user;
    },
    { constraints: { staff_users_email_key: { code: 'EMAIL_TAKEN', field: 'email' } } },
  );
};

// ---- Invites ---------------------------------------------------------------------------------

export type Invite = { id: string; email: string; role: InvitableRole; expiresAt: string };

const isInvitable = (role: string): role is InvitableRole =>
  (INVITABLE_ROLES as readonly string[]).includes(role);

/**
 * An admin invites an email with a role. Admins may grant kitchen, counter or dispatcher only
 * (FORBIDDEN on role otherwise). EMAIL_TAKEN if the email is already staff. An open invite to the
 * same email is revoked. The token is returned once; only its SHA-256 is stored. email must
 * already be normalised (emailSchema).
 */
export const createInvite = async (
  db: Db,
  actor: Staff,
  input: { email: string; role: StaffRole; requestId?: string },
): Promise<{ invite: Invite; token: string }> => {
  if (actor.role !== 'admin') throw new AppError('FORBIDDEN');
  const { role } = input;
  if (!isInvitable(role)) throw new AppError('FORBIDDEN', { field: 'role' });

  const { token, tokenHash } = await newInviteToken();
  const by = { type: 'staff', id: actor.id, role: actor.role } as const;

  const invite = await withTx(
    db,
    async (tx) => {
      if (await staffEmailExists(tx, input.email)) {
        throw new AppError('EMAIL_TAKEN', { field: 'email' });
      }
      const revokedId = await revokeOpenInvite(tx, input.email);
      if (revokedId) {
        await record(tx, {
          actor: by,
          action: 'staff_invite.revoked',
          entity: { type: 'staff_invite', id: revokedId },
          before: { status: 'open' },
          after: { status: 'revoked' },
          requestId: input.requestId,
        });
      }
      const row = await insertInvite(tx, {
        email: input.email,
        role,
        tokenHash,
        invitedBy: actor.id,
      });
      const created: Invite = { ...row, expiresAt: row.expiresAt.toISOString() };
      await record(tx, {
        actor: by,
        action: 'staff_invite.created',
        entity: { type: 'staff_invite', id: created.id },
        after: { email: created.email, role: created.role, expiresAt: created.expiresAt },
        requestId: input.requestId,
      });
      return created;
    },
    // Two admins inviting the same email at the same moment: the second one is told to retry.
    { constraints: { staff_invites_open_email_key: { code: 'CONFLICT', field: 'email' } } },
  );
  return { invite, token };
};

/**
 * Accepting an invite creates the staff member with the invited role and the chosen password. Any
 * token that is unknown, used, revoked or expired is INVITE_INVALID (no hint which). The token is
 * checked before the password is hashed, so a bad token costs no hash CPU; inside the transaction
 * the invite row is locked and checked again, so a token works exactly once. If the email became
 * staff meanwhile it is EMAIL_TAKEN and the invite stays usable (the transaction rolls back). Accepting
 * doesn't sign in. name and password must already be validated (AcceptInviteBody).
 */
export const acceptInvite = async (
  db: Db,
  input: { token: string; name: string; password: string; requestId?: string },
): Promise<Staff> => {
  const tokenHash = await hashToken(input.token);
  if (!(await findUsableInvite(db, tokenHash))) throw new AppError('INVITE_INVALID');

  const passwordHash = await hashPassword(input.password);
  return withTx(
    db,
    async (tx) => {
      const invite = await lockUsableInvite(tx, tokenHash);
      if (!invite) throw new AppError('INVITE_INVALID');

      const { email, role } = invite;
      const user = await insertStaffWithPassword(tx, {
        email,
        name: input.name,
        role,
        passwordHash,
      });
      await markInviteAccepted(tx, invite.id, user.id);
      await record(tx, {
        actor: { type: 'staff', id: user.id, role },
        action: 'staff_user.created',
        entity: { type: 'staff_user', id: user.id },
        after: { email, name: input.name, role, inviteId: invite.id },
        requestId: input.requestId,
      });
      return { id: user.id, name: input.name, email, role };
    },
    { constraints: { staff_users_email_key: { code: 'EMAIL_TAKEN', field: 'email' } } },
  );
};
