import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pgMock = vi.hoisted(() => ({
  instances: [] as Array<{
    options: unknown;
    connect: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  }>,
  connectError: undefined as Error | undefined,
  queryError: undefined as Error | undefined,
}));

vi.mock('pg', () => ({
  Client: vi.fn().mockImplementation(function (options: unknown) {
    const client = {
      options,
      connect: vi.fn(() =>
        pgMock.connectError ? Promise.reject(pgMock.connectError) : Promise.resolve(),
      ),
      query: vi.fn(() =>
        pgMock.queryError ? Promise.reject(pgMock.queryError) : Promise.resolve({ rows: [] }),
      ),
      end: vi.fn(() => Promise.resolve()),
    };
    pgMock.instances.push(client);
    return client;
  }),
}));

import { healthRoutes, pingDatabase, type DbPing } from './health';

const CONNECTION_STRING = 'postgres://test-user@db.invalid/testdb';

const envFor = (appEnv: string) =>
  ({ APP_ENV: appEnv, HYPERDRIVE: { connectionString: CONNECTION_STRING } }) as unknown as Env;

const executionCtx = () => ({
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
});

const appWith = (ping: DbPing) =>
  new Hono<{ Bindings: Env }>().basePath('/api').route('/', healthRoutes(ping));

const get = (app: Hono<{ Bindings: Env }>, path: string, appEnv: string) =>
  app.request(path, {}, envFor(appEnv), executionCtx() as unknown as ExecutionContext);

describe('GET /api/health/db', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorLog.mockRestore();
  });

  it.each(['staging', 'local'])('answers ok in %s when the database responds', async (appEnv) => {
    const ping = vi.fn<DbPing>().mockResolvedValue(undefined);

    const res = await get(appWith(ping), '/api/health/db', appEnv);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(ping).toHaveBeenCalledWith(CONNECTION_STRING, expect.any(Function));
  });

  // Words from the error message that must never reach the response or the log.
  const MESSAGE_MARKERS = ['db.invalid', 'test-user', 'connect failed'];
  // A frame of the error's stack: it must never be logged either.
  const STACK_MARKER = 'health.test.ts';

  const loggedLines = (): string[] => errorLog.mock.calls.map((call: unknown[]) => call.join(' '));

  it('answers not ok (503) when the database fails, logging only the error code', async () => {
    const ping = vi.fn<DbPing>().mockRejectedValue(
      Object.assign(new Error('connect failed: db.invalid as test-user'), {
        code: 'ECONNREFUSED',
      }),
    );

    const res = await get(appWith(ping), '/api/health/db', 'staging');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ status: 'not ok' });
    expect(loggedLines()).toHaveLength(1);
    expect(JSON.parse(loggedLines()[0]!)).toEqual({
      message: 'health_db_failed',
      code: 'ECONNREFUSED',
    });
    for (const leaked of [...MESSAGE_MARKERS, STACK_MARKER]) {
      expect(body).not.toContain(leaked);
      expect(loggedLines().join(' ')).not.toContain(leaked);
    }
  });

  it('logs the error class name when the error has no code, still never the message', async () => {
    const ping = vi
      .fn<DbPing>()
      .mockRejectedValue(new TypeError('connect failed: db.invalid as test-user'));

    const res = await get(appWith(ping), '/api/health/db', 'staging');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ status: 'not ok' });
    expect(loggedLines()).toHaveLength(1);
    expect(JSON.parse(loggedLines()[0]!)).toEqual({
      message: 'health_db_failed',
      name: 'TypeError',
    });
    for (const leaked of [...MESSAGE_MARKERS, STACK_MARKER]) {
      expect(body).not.toContain(leaked);
      expect(loggedLines().join(' ')).not.toContain(leaked);
    }
  });

  it.each(['production', 'preview', '', 'Staging', 'unknown'])(
    'is disabled (404, no database call) when APP_ENV is %j',
    async (appEnv) => {
      const ping = vi.fn<DbPing>().mockResolvedValue(undefined);

      const res = await get(appWith(ping), '/api/health/db', appEnv);

      expect(res.status).toBe(404);
      expect(ping).not.toHaveBeenCalled();
    },
  );

  it('is disabled when APP_ENV is missing', async () => {
    const ping = vi.fn<DbPing>().mockResolvedValue(undefined);
    const app = appWith(ping);

    const res = await app.request(
      '/api/health/db',
      {},
      { HYPERDRIVE: { connectionString: CONNECTION_STRING } } as unknown as Env,
      executionCtx() as unknown as ExecutionContext,
    );

    expect(res.status).toBe(404);
    expect(ping).not.toHaveBeenCalled();
  });

  it('leaves GET /api/health untouched and database-free in production', async () => {
    const ping = vi.fn<DbPing>().mockResolvedValue(undefined);

    const res = await get(appWith(ping), '/api/health', 'production');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(ping).not.toHaveBeenCalled();
  });
});

describe('pingDatabase', () => {
  beforeEach(() => {
    pgMock.instances.length = 0;
    pgMock.connectError = undefined;
    pgMock.queryError = undefined;
  });

  it('runs SELECT 1 on a fresh client with timeouts, and hands its close to waitUntil', async () => {
    const waitUntil = vi.fn();

    await pingDatabase(CONNECTION_STRING, waitUntil);

    expect(pgMock.instances).toHaveLength(1);
    const client = pgMock.instances[0]!;
    expect(client.options).toMatchObject({
      connectionString: CONNECTION_STRING,
      connectionTimeoutMillis: expect.any(Number),
      query_timeout: expect.any(Number),
    });
    expect(client.query).toHaveBeenCalledWith('SELECT 1');
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the connection fails', 'connect'],
    ['the query fails', 'query'],
  ])('still closes the client when %s, and rethrows', async (_label, step) => {
    const failure = new Error('boom');
    if (step === 'connect') pgMock.connectError = failure;
    else pgMock.queryError = failure;
    const waitUntil = vi.fn();

    await expect(pingDatabase(CONNECTION_STRING, waitUntil)).rejects.toBe(failure);

    expect(pgMock.instances[0]!.end).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
