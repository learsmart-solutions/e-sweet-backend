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
const env = { APP_ENV: 'local' };
const send = (method: string, headers: Record<string, string>, options: { site?: string } = {}) =>
  app.request(`${options.site ?? SELF}/api/thing`, { method, headers }, env);

const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];

describe("csrf: Origin must be the request's own origin", () => {
  it('lets GET through from anywhere (it must never change state)', async () => {
    expect((await send('GET', { Origin: 'https://evil.example' })).status).toBe(200);
    expect((await send('GET', {})).status).toBe(200);
  });

  it.each(WRITES)('allows %s from the site origin', async (method) => {
    expect((await send(method, { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(
      200,
    );
  });

  it.each(WRITES)('allows %s on a preview host from that same host', async (method) => {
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
    ['a preview of the site (another origin)', { Origin: PREVIEW }],
    ['a lookalike host (suffix)', { Origin: 'https://esweet.test.evil.example' }],
    ['a lookalike host (prefix)', { Origin: 'https://evilesweet.test' }],
    ['a trailing slash', { Origin: 'https://esweet.test/' }],
    ['upper case (not exactly our origin)', { Origin: 'https://ESWEET.test' }],
    ['plain http to our host', { Origin: 'http://esweet.test' }],
    ['another port', { Origin: 'https://esweet.test:8443' }],
    ['the opaque "null" origin', { Origin: 'null' }],
    ['two origins in one header', { Origin: `${SELF} ${PREVIEW}` }],
    ['no Origin and no Sec-Fetch-Site', {}],
    ['our Origin with Sec-Fetch-Site cross-site', { Origin: SELF, 'Sec-Fetch-Site': 'cross-site' }],
    ['our Origin with Sec-Fetch-Site same-site', { Origin: SELF, 'Sec-Fetch-Site': 'same-site' }],
  ])('refuses a POST from %s with FORBIDDEN', async (_case, headers) => {
    const res = await send('POST', headers);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN', field: null } });
  });

  it('a preview host does not accept writes from the main site', async () => {
    const res = await send(
      'POST',
      { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' },
      { site: PREVIEW },
    );
    expect(res.status).toBe(403);
  });

  it('allows a write with our Origin from a browser that sends no Sec-Fetch-Site', async () => {
    expect((await send('POST', { Origin: SELF })).status).toBe(200);
  });

  it('needs no configuration: no origin setting exists to forget', async () => {
    const res = await app.request(
      `${SELF}/api/thing`,
      { method: 'POST', headers: { Origin: SELF, 'Sec-Fetch-Site': 'same-origin' } },
      {},
    );
    expect(res.status).toBe(200);
  });
});
