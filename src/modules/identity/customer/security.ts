import { AppError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { withTx } from '../../../shared/tx';
import {
  deleteCodesFor,
  deleteGoogleIdentity,
  deleteOtherSessions,
  findCustomer,
  findPasswordHash,
  forgiveLogin,
  reserveLoginAttempt,
  savePassword,
} from './repo';
import {
  counterKeys,
  getCustomerView,
  type CustomerContext,
  type CustomerView,
  type RequestFacts,
} from './service';
import { hashPassword, verifyPassword } from '../common/password';

/** The signed-in customer and the session the request came with. */
export type SignedIn = { userId: string; email: string; sessionId: string };

/**
 * Changes the password, or sets one for a Google-only account (currentPassword left out), then
 * ends every other session of the customer; this one stays signed in. An account with a password
 * must give it: missing is a VALIDATION_ERROR, wrong is INVALID_CREDENTIALS. Wrong guesses count
 * toward the login throttle (10 per email, 20 per IP network, sliding 15 minutes), so a stolen
 * session can't be used to guess the password. Pending password reset codes stop working.
 * newPassword must already be validated (PasswordChangeBody).
 */
export const changePassword = async (
  ctx: CustomerContext,
  req: RequestFacts,
  who: SignedIn,
  input: { currentPassword?: string; newPassword: string },
): Promise<CustomerView> => {
  const currentHash = await findPasswordHash(ctx.db, who.userId);
  if (currentHash !== undefined) {
    if (input.currentPassword === undefined) {
      throw new AppError('VALIDATION_ERROR', {
        field: 'currentPassword',
        message: 'Enter your current password.',
      });
    }
    const keys = await counterKeys(ctx.secret, who.email, req.ip);
    const reservation = await withTx(ctx.db, (tx) => reserveLoginAttempt(tx, keys));
    if (!reservation.allowed) {
      logger.warn({ event: 'customer_password_change_rate_limited', errorCode: 'RATE_LIMITED' });
      throw new AppError('RATE_LIMITED', { retryAfter: reservation.retryAfter });
    }
    if (!(await verifyPassword(currentHash, input.currentPassword))) {
      logger.warn({
        event: 'customer_password_change_failed',
        errorCode: 'INVALID_CREDENTIALS',
        userId: who.userId,
      });
      throw new AppError('INVALID_CREDENTIALS', {
        field: 'currentPassword',
        message: 'Your current password is not correct.',
      });
    }
    await forgiveLogin(ctx.db, { emailKey: keys.email, ipAttemptId: reservation.ipAttemptId });
  }

  // Hash before the transaction opens: it is the slow part and touches no rows.
  const newHash = await hashPassword(input.newPassword);
  await withTx(ctx.db, async (tx) => {
    if (!(await findCustomer(tx, who.userId, { lock: true }))) {
      throw new AppError('UNAUTHENTICATED');
    }
    await savePassword(tx, who.userId, newHash);
    await deleteOtherSessions(tx, who.userId, who.sessionId);
    await deleteCodesFor(tx, who.email);
  });
  logger.info({
    event: currentHash === undefined ? 'customer_password_set' : 'customer_password_changed',
    userId: who.userId,
  });
  return getCustomerView(ctx, who.userId);
};

/**
 * Disconnects Google. Only an account with a password can (NEEDS_PASSWORD otherwise), so nobody
 * is left with no way to sign in. Already disconnected: the same answer, nothing changes.
 */
export const disconnectGoogle = async (
  ctx: CustomerContext,
  userId: string,
): Promise<CustomerView> => {
  const removed = await withTx(ctx.db, async (tx) => {
    // The row lock serialises this with a password change or a second disconnect.
    if (!(await findCustomer(tx, userId, { lock: true }))) throw new AppError('UNAUTHENTICATED');
    if ((await findPasswordHash(tx, userId)) === undefined) throw new AppError('NEEDS_PASSWORD');
    return deleteGoogleIdentity(tx, userId);
  });
  if (removed > 0) logger.info({ event: 'customer_google_disconnected', userId });
  return getCustomerView(ctx, userId);
};
