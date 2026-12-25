/**
 * The API's error codes and the one error type services throw.
 *
 * Every error response has the shape { error: { code, message, field, requestId } }.
 * The HTTP status always comes from this table, never from the caller.
 */

export const ERROR_STATUS = {
  // General
  VALIDATION_ERROR: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID_STATE_TRANSITION: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  DEPENDENCY_UNAVAILABLE: 503,
  // Sign-in and profile (statuses from the customer auth contract)
  EMAIL_TAKEN: 409,
  INVALID_CREDENTIALS: 401,
  USE_GOOGLE: 409,
  EMAIL_NOT_VERIFIED: 403,
  INVALID_ID_TOKEN: 401,
  CODE_INVALID: 400,
  CODE_EXPIRED: 400,
  CODE_LOCKED: 400,
  SIGN_UP_AGAIN: 400,
  RESET_TOKEN_INVALID: 400,
  PHONE_TAKEN: 409,
  INVALID_PHONE: 422,
  REFERRAL_CODE_INVALID: 422,
  REFERRAL_CODE_LOCKED: 409,
  PROFILE_INCOMPLETE: 403,
  // Staff
  INVITE_INVALID: 400,
  // Saved addresses
  ADDRESS_LIMIT_REACHED: 409,
  ADDRESS_LABEL_TAKEN: 409,
  // Checkout
  STORE_CLOSED: 409,
  ITEM_UNAVAILABLE: 409,
  OPTIONS_INVALID: 422,
  // Payments
  ORDER_NOT_PAYABLE: 409,
  PAYMENT_IN_PROGRESS: 409,
  AMOUNT_BELOW_TOTAL: 422,
  AMOUNT_ABOVE_TOTAL: 422,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;
export type ErrorStatus = (typeof ERROR_STATUS)[ErrorCode];

export const ERROR_CODES = Object.keys(ERROR_STATUS) as [ErrorCode, ...ErrorCode[]];

/** Default messages: short, safe to show to a customer, never containing input. */
const DEFAULT_MESSAGE: Record<ErrorCode, string> = {
  VALIDATION_ERROR: 'Some of the details are not valid.',
  UNAUTHENTICATED: 'Sign in to continue.',
  FORBIDDEN: 'You do not have permission to do this.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'This conflicts with something that already exists.',
  INVALID_STATE_TRANSITION: 'This change is not allowed right now.',
  IDEMPOTENCY_KEY_REUSED: 'This request key was already used for a different request.',
  PAYLOAD_TOO_LARGE: 'The request is too large.',
  UNSUPPORTED_MEDIA_TYPE: 'Send the request as JSON.',
  RATE_LIMITED: 'Too many attempts. Try again later.',
  INTERNAL_ERROR: 'Something went wrong on our side. Try again.',
  DEPENDENCY_UNAVAILABLE: 'A service we depend on is unavailable. Try again shortly.',
  EMAIL_TAKEN: 'An account with this email already exists.',
  INVALID_CREDENTIALS: 'Email or password is not correct.',
  USE_GOOGLE: 'This account uses Google sign-in.',
  EMAIL_NOT_VERIFIED: 'Verify your email to sign in.',
  INVALID_ID_TOKEN: 'Google sign-in failed. Try again.',
  CODE_INVALID: 'That code is not correct.',
  CODE_EXPIRED: 'This code has expired. Ask for a new one.',
  CODE_LOCKED: 'Too many wrong tries. Ask for a new code.',
  SIGN_UP_AGAIN: 'We could not finish this sign-up here. Sign up again to get a new code.',
  RESET_TOKEN_INVALID: 'This code has expired. Send a new one.',
  PHONE_TAKEN: 'This phone number is already in use.',
  INVALID_PHONE: 'Enter a valid Nigerian phone number.',
  REFERRAL_CODE_INVALID: 'That referral code is not valid.',
  REFERRAL_CODE_LOCKED: 'A referral code is already set.',
  PROFILE_INCOMPLETE: 'Complete your profile to continue.',
  INVITE_INVALID: 'This invite link is not valid or has expired. Ask for a new one.',
  ADDRESS_LIMIT_REACHED: 'You can save up to 10 addresses. Delete one to add another.',
  ADDRESS_LABEL_TAKEN: 'You already have an address with this name. Choose another name.',
  STORE_CLOSED: 'We are not taking orders right now.',
  ITEM_UNAVAILABLE: 'An item in your bag is not available right now.',
  OPTIONS_INVALID: 'Check the choices for this dish.',
  ORDER_NOT_PAYABLE: 'This order is no longer waiting for payment.',
  PAYMENT_IN_PROGRESS: 'Your payment is being set up. Try again in a moment.',
  AMOUNT_BELOW_TOTAL: 'The amount received is less than the order total.',
  AMOUNT_ABOVE_TOTAL:
    'The amount received is more than ₦10,000 over the order total. Check it for a slipped zero.',
};

/** The fixed, safe message for a code (what AppError uses when none is given). */
export const defaultMessage = (code: ErrorCode): string => DEFAULT_MESSAGE[code];

export class AppError extends Error {
  override readonly name = 'AppError';
  readonly code: ErrorCode;
  readonly status: ErrorStatus;
  readonly field: string | null;
  /** Seconds until a retry can succeed; sent as Retry-After (RATE_LIMITED). */
  readonly retryAfter: number | null;

  constructor(
    code: ErrorCode,
    options: { message?: string; field?: string | null; retryAfter?: number } = {},
  ) {
    super(options.message ?? DEFAULT_MESSAGE[code]);
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.field = options.field ?? null;
    this.retryAfter = options.retryAfter ?? null;
  }
}

export type ErrorBody = {
  error: { code: ErrorCode; message: string; field: string | null; requestId: string };
};

export const errorBody = (error: AppError, requestId: string): ErrorBody => ({
  error: { code: error.code, message: error.message, field: error.field, requestId },
});

/**
 * Facts about an error that are safe to log: its class name, a `driverCode` (a Postgres SQLSTATE
 * such as 23505, or a driver/network code such as ECONNREFUSED), and a constraint name. Looks through `cause` (Drizzle wraps pg errors). Never the message, detail or
 * stack: Postgres puts values there, such as `Key (phone)=(+234…)`.
 */
export const errorFacts = (
  error: unknown,
): { errorName?: string; driverCode?: string; constraint?: string } => {
  const facts: { errorName?: string; driverCode?: string; constraint?: string } = {};
  if (error instanceof Error) facts.errorName = error.name;
  else facts.errorName = error === null ? 'null' : typeof error;

  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (
      facts.driverCode === undefined &&
      typeof record.code === 'string' &&
      CODE.test(record.code)
    ) {
      facts.driverCode = record.code;
    }
    if (
      facts.constraint === undefined &&
      typeof record.constraint === 'string' &&
      IDENTIFIER.test(record.constraint)
    ) {
      facts.constraint = record.constraint;
    }
    current = record.cause;
  }
  return facts;
};

const CODE = /^[A-Z0-9_]{2,40}$/;
const IDENTIFIER = /^[a-z0-9_]{1,63}$/;
