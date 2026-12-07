import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ConfigError } from '../shared/config';
import { AppError, errorBody, errorFacts, type ErrorCode } from '../shared/errors';
import { logger } from '../shared/logger';
import type { AppEnv } from './openapi';

/** Statuses Hono itself raises (e.g. malformed JSON is a 400) and the code each one becomes. */
const HTTP_EXCEPTION_CODE: Record<number, ErrorCode> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

const toAppError = (error: unknown): AppError => {
  if (error instanceof AppError) return error;
  if (error instanceof HTTPException) {
    // Hono's own messages can quote the input, so only the code's default message is used.
    return new AppError(HTTP_EXCEPTION_CODE[error.status] ?? 'INTERNAL_ERROR');
  }
  return new AppError('INTERNAL_ERROR');
};

/**
 * Turns any failure into { error: { code, message, field, requestId } }. Never sends a stack,
 * SQL, a Postgres detail or a config value; unexpected errors get INTERNAL_ERROR's fixed message.
 */
export const handleError = (error: unknown, c: Context<AppEnv>): Response => {
  const requestId = c.get('requestId') ?? 'unknown';
  const appError = toAppError(error);

  if (appError.status >= 500) {
    logger.error({
      event: 'request_failed',
      requestId,
      route: c.req.routePath,
      errorCode: appError.code,
      ...errorFacts(error),
      ...(error instanceof ConfigError ? { configKey: error.key } : {}),
    });
  }

  c.header('X-Request-Id', requestId);
  if (appError.retryAfter !== null) {
    c.header('Retry-After', String(Math.max(1, Math.ceil(appError.retryAfter))));
  }
  return c.json(errorBody(appError, requestId), appError.status);
};

export const onError: ErrorHandler<AppEnv> = (error, c) => handleError(error, c);

export const notFound: NotFoundHandler<AppEnv> = (c) => handleError(new AppError('NOT_FOUND'), c);
