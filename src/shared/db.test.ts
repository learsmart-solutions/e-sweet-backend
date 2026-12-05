import { beforeEach, describe, expect, it, vi } from 'vitest';

const pgMock = vi.hoisted(() => ({
  instances: [] as Array<{
    options: unknown;
    connect: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  }>,
  connectError: undefined as Error | undefined,
  endError: undefined as Error | undefined,
}));

vi.mock('pg', () => ({
  Client: vi.fn().mockImplementation(function (options: unknown) {
    const client = {
      options,
      connect: vi.fn(() =>
        pgMock.connectError ? Promise.reject(pgMock.connectError) : Promise.resolve(),
      ),
      end: vi.fn(() => (pgMock.endError ? Promise.reject(pgMock.endError) : Promise.resolve())),
    };
    pgMock.instances.push(client);
    return client;
  }),
}));

import { createRequestDb } from './db';

const URL = 'postgres://test-user@db.invalid/testdb';

beforeEach(() => {
  pgMock.instances.length = 0;
  pgMock.connectError = undefined;
  pgMock.endError = undefined;
});

describe('createRequestDb', () => {
  it('opens nothing until get() is called, and close() then has nothing to do', () => {
    const connectionString = vi.fn(() => URL);
    const requestDb = createRequestDb(connectionString);

    expect(requestDb.close()).toBeUndefined();
    expect(pgMock.instances).toHaveLength(0);
    expect(connectionString).not.toHaveBeenCalled();
  });

  it('connects once with timeouts, and every get() in the request shares that client', async () => {
    const requestDb = createRequestDb(() => URL);

    const [a, b] = await Promise.all([requestDb.get(), requestDb.get()]);
    const c = await requestDb.get();

    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(pgMock.instances).toHaveLength(1);
    expect(pgMock.instances[0]!.options).toMatchObject({
      connectionString: URL,
      connectionTimeoutMillis: expect.any(Number),
      query_timeout: expect.any(Number),
    });
    expect(pgMock.instances[0]!.connect).toHaveBeenCalledTimes(1);
  });

  it('closes the client after use', async () => {
    const requestDb = createRequestDb(() => URL);
    await requestDb.get();

    await requestDb.close();

    expect(pgMock.instances[0]!.end).toHaveBeenCalledTimes(1);
  });

  it('still closes the client when the connection failed, and get() rejects', async () => {
    pgMock.connectError = new Error('connect failed');
    const requestDb = createRequestDb(() => URL);

    await expect(requestDb.get()).rejects.toThrow('connect failed');
    await requestDb.close();

    expect(pgMock.instances[0]!.end).toHaveBeenCalledTimes(1);
  });

  it('swallows a failed close: it cannot change the response', async () => {
    pgMock.endError = new Error('socket gone');
    const requestDb = createRequestDb(() => URL);
    await requestDb.get();

    await expect(requestDb.close()).resolves.toBeUndefined();
  });
});
