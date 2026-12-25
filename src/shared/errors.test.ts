import { describe, expect, it } from 'vitest';
import { AppError, ERROR_CODES, ERROR_STATUS, errorBody, errorFacts } from './errors';

describe('AppError', () => {
  it.each(ERROR_CODES)('%s takes its status from the table', (code) => {
    const error = new AppError(code);

    expect(error.status).toBe(ERROR_STATUS[code]);
    expect(error.field).toBeNull();
    expect(error.message.length).toBeGreaterThan(0);
  });

  it('keeps the statuses agreed in the research note and the auth contract', () => {
    expect(ERROR_STATUS).toMatchObject({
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
      REFERRAL_CODE_LOCKED: 409,
      PROFILE_INCOMPLETE: 403,
    });
  });

  it('carries a field and a custom message when given', () => {
    const error = new AppError('PHONE_TAKEN', { field: 'phone', message: 'Already in use.' });

    expect(errorBody(error, 'req-1')).toEqual({
      error: {
        code: 'PHONE_TAKEN',
        message: 'Already in use.',
        field: 'phone',
        requestId: 'req-1',
      },
    });
  });
});

describe('errorFacts', () => {
  it('takes the SQLSTATE and constraint from a wrapped pg error, never its text', () => {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint: 'users_phone_key',
      detail: 'Key (phone)=(+2348031234567) already exists.',
    });
    const wrapped = new Error('Failed query: insert into users ...', { cause: pgError });

    expect(errorFacts(wrapped)).toEqual({
      errorName: 'Error',
      driverCode: '23505',
      constraint: 'users_phone_key',
    });
  });

  it.each([
    ['a string', 'x', { errorName: 'string' }],
    ['null', null, { errorName: 'null' }],
    ['undefined', undefined, { errorName: 'undefined' }],
  ])('names %s without failing', (_label, thrown, expected) => {
    expect(errorFacts(thrown)).toEqual(expected);
  });

  it('ignores codes and constraints that are not plain identifiers', () => {
    const odd = Object.assign(new Error('x'), {
      code: 'ada@example.com',
      constraint: 'Key (email)=(ada@example.com)',
    });

    expect(errorFacts(odd)).toEqual({ errorName: 'Error' });
  });

  it('stops on a cause cycle', () => {
    const a: { code?: string; cause?: unknown } = {};
    a.cause = a;

    expect(errorFacts(a)).toEqual({ errorName: 'object' });
  });
});
