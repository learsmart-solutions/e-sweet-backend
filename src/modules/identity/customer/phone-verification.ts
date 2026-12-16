import { AppError, errorFacts } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { withTx } from '../../../shared/tx';
import { CODE_MINUTES, CODE_TRIES } from './auth';
import {
  countPhoneCodeTry,
  deletePhoneCode,
  findCustomer,
  markPhoneVerified,
  phoneVerifiedElsewhere,
  savePhoneCode,
} from './repo';
import {
  RESEND_SECONDS,
  codeSent,
  enforce,
  getCustomerView,
  type CustomerContext,
  type CustomerView,
  type RequestFacts,
} from './service';
import type { SmsSender } from './sms';
import type { PhoneCodePurpose } from './tables';
import { rateLimitNetwork } from '../common/network';
import { deriveSecret, keyedHash } from '../common/tokens';

const HOUR = 60 * 60;
/**
 * SMS codes cost money and land on someone's phone, so each is capped: per customer, per phone
 * number (so many accounts can't flood one number) and per IP network, an hour.
 */
export const PHONE_CODE_LIMITS = { user: 5, phone: 5, ip: 20 } as const;
const PURPOSE: PhoneCodePurpose = 'verify_phone';

/** A uniform 6-digit code, 000000 to 999999 (rejection sampling, so no digit is favoured). */
export const newSixDigitCode = (): string => {
  const limit = 2 ** 32 - (2 ** 32 % 1_000_000);
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (n < limit) return String(n % 1_000_000).padStart(6, '0');
  }
};

/** The stored form of a code: an HMAC bound to the purpose, the customer and the phone. */
const hashPhoneCode = async (
  secret: string,
  input: { purpose: PhoneCodePurpose; userId: string; phone: string; code: string },
) =>
  keyedHash(
    await deriveSecret(secret, 'customer-phone-codes'),
    `${input.purpose}:${input.userId}:${input.phone}:${input.code}`,
  );

const counterKeys = async (
  secret: string,
  input: { userId: string; phone: string; ip: string },
) => {
  const key = await deriveSecret(secret, 'customer-counters');
  return {
    user: await keyedHash(key, `user:${input.userId}`),
    phone: await keyedHash(key, `phone:${input.phone}`),
    ip: await keyedHash(key, `ip:${rateLimitNetwork(input.ip)}`),
  };
};

/**
 * Texts a 6-digit code to the phone on the customer's profile (set with PATCH /me). PHONE_REQUIRED
 * with no phone, PHONE_ALREADY_VERIFIED once it is verified, PHONE_TAKEN if another account has
 * verified it. Then the hourly caps and a 45-second wait per customer. A new code replaces the
 * last one and gets 3 fresh tries. DEPENDENCY_UNAVAILABLE if the SMS provider fails; the code
 * stays and can be resent after the wait.
 */
export const sendPhoneCode = async (
  ctx: CustomerContext,
  req: RequestFacts,
  sms: SmsSender,
  userId: string,
) => {
  const customer = await findCustomer(ctx.db, userId);
  if (!customer) throw new AppError('UNAUTHENTICATED');
  const phone = customer.phone;
  if (!phone) throw new AppError('PHONE_REQUIRED', { field: 'phone' });
  if (customer.phoneVerifiedAt) throw new AppError('PHONE_ALREADY_VERIFIED', { field: 'phone' });
  if (await phoneVerifiedElsewhere(ctx.db, phone, userId)) {
    throw new AppError('PHONE_TAKEN', { field: 'phone' });
  }

  const keys = await counterKeys(ctx.secret, { userId, phone, ip: req.ip });
  await enforce(ctx.db, [
    {
      bucket: 'customer_sms_user',
      key: keys.user,
      limit: PHONE_CODE_LIMITS.user,
      windowSeconds: HOUR,
    },
    {
      bucket: 'customer_sms_phone',
      key: keys.phone,
      limit: PHONE_CODE_LIMITS.phone,
      windowSeconds: HOUR,
    },
    { bucket: 'customer_sms_ip', key: keys.ip, limit: PHONE_CODE_LIMITS.ip, windowSeconds: HOUR },
  ]);
  await enforce(ctx.db, [
    { bucket: 'customer_sms_wait', key: keys.user, limit: 1, windowSeconds: RESEND_SECONDS },
  ]);

  const code = newSixDigitCode();
  await savePhoneCode(ctx.db, {
    userId,
    purpose: PURPOSE,
    phone,
    codeHash: await hashPhoneCode(ctx.secret, { purpose: PURPOSE, userId, phone, code }),
    minutes: CODE_MINUTES,
  });
  try {
    await sms.sendCode({ to: phone, code, expiresInMinutes: CODE_MINUTES });
  } catch (error) {
    logger.error({
      event: 'sms_code_send_failed',
      errorCode: 'DEPENDENCY_UNAVAILABLE',
      userId,
      ...errorFacts(error),
    });
    throw new AppError('DEPENDENCY_UNAVAILABLE');
  }
  return codeSent('code_sent');
};

/**
 * Checks the texted code and marks the phone verified. Every try counts before the check, so tries
 * sent at once each count: a wrong 3rd try cancels the code (CODE_LOCKED), as do later ones.
 * CODE_INVALID with no live code, CODE_EXPIRED after 10 minutes or if the profile's phone changed
 * since the code was sent. The right code sent twice at once works once. PHONE_TAKEN if another
 * account verified the number in the meantime.
 */
export const verifyPhoneCode = async (
  ctx: CustomerContext,
  userId: string,
  input: { code: string },
): Promise<CustomerView> => {
  const attempt = await countPhoneCodeTry(ctx.db, userId, PURPOSE);
  if (!attempt) throw new AppError('CODE_INVALID', { field: 'code' });
  const lock = async () => {
    await deletePhoneCode(ctx.db, userId, PURPOSE);
    return new AppError('CODE_LOCKED', { field: 'code' });
  };
  if (attempt.tries > CODE_TRIES) throw await lock();
  if (attempt.expired) {
    await deletePhoneCode(ctx.db, userId, PURPOSE);
    throw new AppError('CODE_EXPIRED', { field: 'code' });
  }
  const hash = await hashPhoneCode(ctx.secret, {
    purpose: PURPOSE,
    userId,
    phone: attempt.phone,
    code: input.code,
  });
  if (hash !== attempt.codeHash) {
    if (attempt.tries >= CODE_TRIES) throw await lock();
    throw new AppError('CODE_INVALID', { field: 'code' });
  }

  await withTx(
    ctx.db,
    async (tx) => {
      const current = await findCustomer(tx, userId, { lock: true });
      if (!current) throw new AppError('UNAUTHENTICATED');
      if (current.phone !== attempt.phone) {
        throw new AppError('CODE_EXPIRED', { field: 'code' });
      }
      if (!(await deletePhoneCode(tx, userId, PURPOSE, attempt.codeHash))) {
        throw new AppError('CODE_INVALID', { field: 'code' });
      }
      if (current.phoneVerifiedAt) return;
      if (await phoneVerifiedElsewhere(tx, attempt.phone, userId)) {
        throw new AppError('PHONE_TAKEN', { field: 'phone' });
      }
      await markPhoneVerified(tx, userId);
    },
    { constraints: { users_verified_phone_key: { code: 'PHONE_TAKEN', field: 'phone' } } },
  );
  return getCustomerView(ctx, userId);
};
