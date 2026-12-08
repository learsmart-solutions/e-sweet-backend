import { createRoute, z } from '@hono/zod-openapi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../shared/config';
import { AppError, ERROR_CODES, ERROR_STATUS, type ErrorCode } from '../shared/errors';
import { createApp } from './app';
import { errorResponse, jsonBody } from './openapi';

const EMAIL = 'ada.obi@example.com';
const PHONE = '+2348031234567';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const createThing = createRoute({
  method: 'post',
  path: '/things',
  request: {
    body: jsonBody(
      z.object({
        name: z.string().min(1, 'Enter a name.'),
        contact: z.object({ phone: z.string().regex(/^\+234\d{10}$/, 'Enter a valid phone.') }),
      }),
    ),
  },
  responses: {
    201: {
      description: 'Created.',
      content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } },
    },
    422: errorResponse('Invalid input.'),
  },
});

const createStrictThing = createRoute({
  method: 'post',
  path: '/strict-things',
  request: { body: jsonBody(z.strictObject({ name: z.string() })) },
  responses: {
    201: {
      description: 'Created.',
      content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } },
    },
    422: errorResponse('Invalid input.'),
  },
});

const app = createApp((api) => {
  api.openapi(createStrictThing, (c) => c.json({ ok: true }, 201));
  api.get('/throw/app/:code', (c) => {
    throw new AppError(c.req.param('code') as ErrorCode);
  });
  api.get('/throw/field', () => {
    throw new AppError('PHONE_TAKEN', { field: 'phone' });
  });
  api.get('/throw/retry', () => {
    throw new AppError('RATE_LIMITED', { retryAfter: 12.2 });
  });
  api.get('/throw/string', () => {
    throw 'x';
  });
  api.get('/throw/null', () => {
    throw null;
  });
  api.get('/throw/pg', () => {
    const pgError = Object.assign(new Error(`duplicate key value violates "users_email_key"`), {
      code: '23505',
      constraint: 'users_email_key',
      detail: `Key (email)=(${EMAIL}) already exists.`,
      where: 'SQL statement "insert into users (email, phone) values ($1, $2)"',
    });
    throw new Error(`Failed query: insert into users values ('${EMAIL}', '${PHONE}')`, {
      cause: pgError,
    });
  });
  api.get('/throw/config', () => {
    throw new ConfigError('HYPERDRIVE', 'missing');
  });
  api.get('/throw/custom-name', () => {
    class Custom extends Error {
      override name = 'Adaeze Obi <ada.obi@example.com>';
    }
    throw new Custom(`failed for ${EMAIL}`);
  });
  api.openapi(createThing, (c) => c.json({ ok: true }, 201));
});

let logged: string[];
const spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  logged = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    spies.push(
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      }),
    );
  }
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

type Body = { error: { code: string; message: string; field: string | null; requestId: string } };

const call = async (path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  const text = await res.text();
  return { res, text, body: JSON.parse(text) as Body };
};

describe('error shape', () => {
  it.each(ERROR_CODES)('%s answers with its status and the exact shape', async (code) => {
    const { res, body } = await call(`/api/throw/app/${code}`);

    expect(res.status).toBe(ERROR_STATUS[code]);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(Object.keys(body)).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'field', 'message', 'requestId']);
    expect(body.error.code).toBe(code);
    expect(body.error.field).toBeNull();
    expect(body.error.requestId).toBe(res.headers.get('x-request-id'));
  });

  it('carries the field the service blamed', async () => {
    const { res, body } = await call('/api/throw/field');

    expect(res.status).toBe(409);
    expect(body.error).toMatchObject({ code: 'PHONE_TAKEN', field: 'phone' });
  });

  it('sends Retry-After in whole seconds when the service gives one, and not otherwise', async () => {
    const { res } = await call('/api/throw/retry');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('13');

    const plain = await call('/api/throw/app/RATE_LIMITED');
    expect(plain.res.headers.get('Retry-After')).toBeNull();
  });

  it.each(['string', 'null'])('turns a thrown %s into INTERNAL_ERROR', async (kind) => {
    const { res, body } = await call(`/api/throw/${kind}`);

    expect(res.status).toBe(500);
    expect(body.error).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Something went wrong on our side. Try again.',
      field: null,
      requestId: res.headers.get('x-request-id'),
    });
  });

  it('never sends or logs a Postgres error, its SQL or the values in it', async () => {
    const { res, text, body } = await call('/api/throw/pg');

    expect(res.status).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
    for (const leak of [
      EMAIL,
      PHONE,
      'Key (',
      'insert into',
      'duplicate key',
      'users_email_key',
      'at ',
    ]) {
      expect(text).not.toContain(leak);
    }
    const errorLine = logged
      .map((line) => JSON.parse(line))
      .find((l) => l.event === 'request_failed');
    expect(errorLine).toMatchObject({
      level: 'error',
      errorCode: 'INTERNAL_ERROR',
      driverCode: '23505',
      constraint: 'users_email_key',
      requestId: body.error.requestId,
    });
    for (const leak of [EMAIL, PHONE, 'Key (', 'insert into', 'duplicate key']) {
      expect(logged.join('\n')).not.toContain(leak);
    }
  });

  it('logs a custom error whose name holds personal data as OtherError', async () => {
    const { res, text } = await call('/api/throw/custom-name');

    expect(res.status).toBe(500);
    const errorLine = logged
      .map((line) => JSON.parse(line))
      .find((l) => l.event === 'request_failed');
    expect(errorLine).toMatchObject({ errorName: 'OtherError', errorCode: 'INTERNAL_ERROR' });
    for (const leak of [EMAIL, 'Adaeze', 'ada.obi']) {
      expect(text).not.toContain(leak);
      expect(logged.join('\n')).not.toContain(leak);
    }
  });

  it('answers a missing config key with INTERNAL_ERROR and logs only the key name', async () => {
    const { res, body } = await call('/api/throw/config');

    expect(res.status).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(logged.join('\n')).toContain('"configKey":"HYPERDRIVE"');
  });
});

describe('request id', () => {
  it('ignores the client X-Request-Id and sends our own UUID, matching the body', async () => {
    const { res, body } = await call('/api/throw/app/FORBIDDEN', {
      headers: { 'X-Request-Id': 'client-chosen-id%0D%0Aforged: 1' },
    });

    expect(res.headers.get('x-request-id')).toMatch(UUID);
    expect(body.error.requestId).toBe(res.headers.get('x-request-id'));
    expect(logged.join('\n')).not.toContain('client-chosen-id');
  });

  it('is on 404s for unknown paths, inside and outside /api', async () => {
    for (const path of ['/api/nope', '/nope']) {
      const { res, body } = await call(path);

      expect(res.status).toBe(404);
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.requestId).toBe(res.headers.get('x-request-id'));
      expect(body.error.requestId).toMatch(UUID);
    }
  });

  it('is on 500s, including non-Error throws', async () => {
    const { res, body } = await call('/api/throw/string');

    expect(body.error.requestId).toBe(res.headers.get('x-request-id'));
    expect(body.error.requestId).toMatch(UUID);
  });

  it('is on successful responses, and each request gets a new one', async () => {
    const first = await app.request('/api/health');
    const second = await app.request('/api/health');

    expect(first.headers.get('x-request-id')).toMatch(UUID);
    expect(second.headers.get('x-request-id')).not.toBe(first.headers.get('x-request-id'));
  });

  it('writes one access-log line with the route pattern and status, never the raw URL', async () => {
    await call('/api/throw/app/NOT_FOUND?email=ada.obi%40example.com');

    const access = logged.map((line) => JSON.parse(line)).filter((l) => l.event === 'request');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({
      method: 'GET',
      route: '/api/throw/app/:code',
      status: 404,
      durationMs: expect.any(Number),
    });
    expect(logged.join('\n')).not.toContain('ada.obi');
  });
});

describe('validation', () => {
  const post = (body: string, contentType = 'application/json') =>
    call('/api/things', { method: 'POST', headers: { 'Content-Type': contentType }, body });

  it('accepts a valid body', async () => {
    const res = await app.request('/api/things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Jollof', contact: { phone: PHONE } }),
    });

    expect(res.status).toBe(201);
  });

  it('blames the first failing field, by its path, with the schema message', async () => {
    const { res, body } = await post(JSON.stringify({ name: 'Jollof', contact: { phone: '123' } }));

    expect(res.status).toBe(422);
    expect(body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'contact.phone',
      message: 'Enter a valid phone.',
    });
  });

  it('uses the fixed message when the schema has none, never Zod English', async () => {
    const { body } = await post(JSON.stringify({ name: 42, contact: { phone: PHONE } }));

    expect(body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'name',
      message: 'Some of the details are not valid.',
    });
  });

  it('does not echo an unknown key the client chose', async () => {
    const { body, text } = await call('/api/strict-things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Jollof', [EMAIL]: 1 }),
    });

    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Some of the details are not valid.');
    expect(text).not.toContain(EMAIL);
  });

  it('validates a body sent without a Content-Type', async () => {
    const res = await app.request('/api/things', { method: 'POST', body: '{}' });

    expect(res.status).not.toBe(201);
  });

  it('never echoes the input back or logs it', async () => {
    const { text } = await post(JSON.stringify({ name: EMAIL, contact: { phone: `x${PHONE}x` } }));

    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain(PHONE);
    expect(logged.join('\n')).not.toContain(EMAIL);
    expect(logged.join('\n')).not.toContain(PHONE);
  });

  it('answers malformed JSON with VALIDATION_ERROR and no parser message', async () => {
    const { res, body, text } = await post(`{"name": "${EMAIL}",`);

    expect(res.status).toBe(422);
    expect(body.error).toMatchObject({ code: 'VALIDATION_ERROR', field: null });
    expect(text).not.toContain(EMAIL);
  });

  it.each(['application/x-www-form-urlencoded', 'text/plain'])(
    'refuses a %s body with UNSUPPORTED_MEDIA_TYPE',
    async (contentType) => {
      const { res, body, text } = await post(`name=${EMAIL}`, contentType);

      expect(res.status).toBe(415);
      expect(body.error).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', field: null });
      expect(text).not.toContain(EMAIL);
    },
  );
});
