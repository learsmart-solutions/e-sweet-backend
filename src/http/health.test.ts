import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pgMock = vi.hoisted(() => ({
  instances: [] as Array<{
    connect: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  }>,
  connectError: undefined as Error | undefined,
  queryError: undefined as Error | undefined,
}));

vi.mock('pg', () => ({
  Client: vi.fn().mockImplementation(function () {
    const client = {
      connect: vi.fn(() =>
        pgMock.connectError ? Promise.reject(pgMock.connectError) : Promise.resolve(),
      ),
      query: vi.fn(() =>
        pgMock.queryError
          ? Promise.reject(pgMock.queryError)
          : Promise.resolve({ rows: [], fields: [], rowCount: 1, command: 'SELECT' }),
      ),
      end: vi.fn(() => Promise.resolve()),
    };
    pgMock.instances.push(client);
    return client;
  }),
}));

import { buildApp } from '../index';

const app = buildApp();

const CONNECTION_STRING = 'postgres://test-user@db.invalid/testdb';

const envFor = (appEnv?: string) => ({
  ...(appEnv === undefined ? {} : { APP_ENV: appEnv }),
  HYPERDRIVE: { connectionString: CONNECTION_STRING },
});

const executionCtx = () => ({ waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} });

const get = (path: string, appEnv?: string, ctx = executionCtx()) =>
  app.request(path, {}, envFor(appEnv), ctx as unknown as ExecutionContext);

let errorLog: ReturnType<typeof vi.spyOn>;
let infoLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  pgMock.instances.length = 0;
  pgMock.connectError = undefined;
  pgMock.queryError = undefined;
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  infoLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  errorLog.mockRestore();
  infoLog.mockRestore();
});

const loggedErrors = (): Array<Record<string, unknown>> =>
  errorLog.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])));

// Words from the error message, and a frame of its stack, that must never leave the Worker.
const MESSAGE_MARKERS = ['db.invalid', 'test-user', 'connect failed'];
const STACK_MARKER = 'health.test.ts';

describe('GET /api/health', () => {
  it('answers ok in production and opens no database client', async () => {
    const ctx = executionCtx();

    const res = await get('/api/health', 'production', ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(pgMock.instances).toHaveLength(0);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });
});

describe('GET /api/health/db', () => {
  it.each(['staging', 'local'])('answers ok in %s when the database responds', async (appEnv) => {
    const ctx = executionCtx();

    const res = await get('/api/health/db', appEnv, ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(pgMock.instances).toHaveLength(1);
    expect(pgMock.instances[0]!.query).toHaveBeenCalledTimes(1);
    // The client is closed after the response, through waitUntil.
    expect(pgMock.instances[0]!.end).toHaveBeenCalledTimes(1);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the connection fails', 'connect'],
    ['the query fails', 'query'],
  ])('answers 503 when %s, logging only the code, and still closes', async (_label, step) => {
    const failure = Object.assign(new Error('connect failed: db.invalid as test-user'), {
      code: 'ECONNREFUSED',
    });
    if (step === 'connect') pgMock.connectError = failure;
    else pgMock.queryError = failure;
    const ctx = executionCtx();

    const res = await get('/api/health/db', 'staging', ctx);
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ status: 'not ok' });
    const failed = loggedErrors().filter((line) => line.event === 'health_db_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ level: 'error', driverCode: 'ECONNREFUSED' });
    const everything = [body, ...errorLog.mock.calls.flat(), ...infoLog.mock.calls.flat()].join(
      ' ',
    );
    for (const leaked of [...MESSAGE_MARKERS, STACK_MARKER]) {
      expect(everything).not.toContain(leaked);
    }
    expect(pgMock.instances[0]!.end).toHaveBeenCalledTimes(1);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it('logs the error class name when the error has no code, still never the message', async () => {
    pgMock.connectError = new TypeError('connect failed: db.invalid as test-user');

    const res = await get('/api/health/db', 'staging');

    expect(res.status).toBe(503);
    const failed = loggedErrors().find((line) => line.event === 'health_db_failed');
    expect(failed).toMatchObject({ errorName: 'TypeError' });
    expect(JSON.stringify(loggedErrors())).not.toMatch(/db\.invalid|test-user|connect failed/);
  });

  it.each(['production', 'preview'])('is disabled (404, no client) in %s', async (appEnv) => {
    const res = await get('/api/health/db', appEnv);

    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    expect(pgMock.instances).toHaveLength(0);
  });

  it.each([undefined, '', 'Staging', 'unknown'])(
    'fails loudly (500, no client) when APP_ENV is %j',
    async (appEnv) => {
      const res = await get('/api/health/db', appEnv);

      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
      expect(pgMock.instances).toHaveLength(0);
      expect(loggedErrors().find((line) => line.event === 'request_failed')).toMatchObject({
        configKey: 'APP_ENV',
      });
    },
  );
});
