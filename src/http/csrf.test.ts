import { describe, expect, it } from 'vitest';
import { createApp } from './app';
import { csrf } from './csrf';

const app = createApp((api) => {
  api.use('*', csrf());
  api.get('/thing', (c) => c.json({ ok: true }));
  api.post('/thing', (c) => c.json({ ok: true }));
  api.put('/thing', (c) => c.json({ ok: true }));
  api.patch('/thing', (c) => c.json({ ok: true }));
  api.delete('/thing', (c) => c.json({ ok: true }));
});

const SELF = 'https://esweet.test';
const PREVIEW = 'https://pr-42.esweet-web.pages.dev';
const env = { APP_ENV: 'local', ALLOWED_ORIGINS: `${SELF},${PREVIEW}` };
const send = (
  method: string,
  headers: Record<string, string>,
  options: { site?: string; env?: Record<string, string> } = {},
) => app.request(`${options.site ?? SELF}/api/thing`, { method, headers }, options.env ?? env);

const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];

describe('csrf: exact Origin allowlist (ALLOWED_ORIGINS)', () => {
  it('lets GET through from anywhere (it must never change state)', async () => {
    expect((await send('GET', { Origin: 'https://evil.example' })).status).toBe(200);
    expect((await send('GET', {})).status).toBe(200);
  });

  it.each(WRITES)('allows %s from the site origin', async (method) => {
    expect((await send(method, { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(
      200,
    );
  });

  it.each(WRITES)('allows %s from a listed preview origin on its own host', async (method) => {
    const res = await send(
      method,
      { Origin: PREVIEW, 'Sec-Fetch-Site': 'same-origin' },
      { site: PREVIEW },
    );
    expect(res.status).toBe(200);
  });

  it.each(WRITES)(
    'refuses %s with no Origin, even when Sec-Fetch-Site says same-origin',
    async (method) => {
      const res = await send(method, { 'Sec-Fetch-Site': 'same-origin' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN', field: null } });
    },
  );

  it.each([
    ['another site', { Origin: 'https://evil.example' }],
    ['an unlisted preview', { Origin: 'https://pr-43.esweet-web.pages.dev' }],
    ['a lookalike host (suffix)', { Origin: 'https://esweet.test.evil.example' }],
    ['a lookalike host (prefix)', { Origin: 'https://evilesweet.test' }],
    ['a trailing slash', { Origin: 'https://esweet.test/' }],
    ['upper case (not exactly as listed)', { Origin: 'https://ESWEET.test' }],
    ['plain http to our host', { Origin: 'http://esweet.test' }],
    ['another port', { Origin: 'https://esweet.test:8443' }],
    ['the opaque "null" origin', { Origin: 'null' }],
    ['two origins in one header', { Origin: `${SELF} ${PREVIEW}` }],
    ['no Origin and no Sec-Fetch-Site', {}],
    [
      'a listed Origin with Sec-Fetch-Site cross-site',
      { Origin: SELF, 'Sec-Fetch-Site': 'cross-site' },
    ],
    [
      'a listed Origin with Sec-Fetch-Site same-site',
      { Origin: SELF, 'Sec-Fetch-Site': 'same-site' },
    ],
  ])('refuses a POST from %s with FORBIDDEN', async (_case, headers) => {
    const res = await send('POST', headers);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN', field: null } });
  });

  it('only the list counts: our own host is refused when it is not listed', async () => {
    const res = await send(
      'POST',
      { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' },
      { env: { APP_ENV: 'local', ALLOWED_ORIGINS: PREVIEW } },
    );
    expect(res.status).toBe(403);
  });

  it('fails closed when ALLOWED_ORIGINS is missing or empty: no write gets through', async () => {
    const configs: Record<string, string>[] = [
      { APP_ENV: 'local' },
      { APP_ENV: 'local', ALLOWED_ORIGINS: '' },
    ];
    for (const config of configs) {
      const res = await send(
        'POST',
        { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' },
        { env: config },
      );
      expect(res.status).not.toBe(200);
      expect(res.status).toBeGreaterThanOrEqual(403);
    }
  });

  it('ignores spaces around listed origins', async () => {
    const res = await send(
      'POST',
      { Origin: PREVIEW, 'Sec-Fetch-Site': 'same-origin' },
      { site: PREVIEW, env: { APP_ENV: 'local', ALLOWED_ORIGINS: ` ${SELF} , ${PREVIEW} ` } },
    );
    expect(res.status).toBe(200);
  });
});
