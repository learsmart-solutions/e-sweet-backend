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

const env = { APP_ENV: 'local' };
const SELF = 'https://esweet.test';
const send = (method: string, headers: Record<string, string>) =>
  app.request(`${SELF}/api/thing`, { method, headers }, env);

describe('csrf', () => {
  it('lets GET through from anywhere (it must never change state)', async () => {
    expect((await send('GET', { Origin: 'https://evil.example' })).status).toBe(200);
    expect((await send('GET', {})).status).toBe(200);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('allows %s from our own origin', async (method) => {
    expect((await send(method, { Origin: SELF })).status).toBe(200);
  });

  it('allows a same-origin request with no Origin when Sec-Fetch-Site says same-origin', async () => {
    expect((await send('POST', { 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
  });

  it.each([
    ['another site', { Origin: 'https://evil.example' }],
    ['a lookalike host', { Origin: 'https://esweet.test.evil.example' }],
    ['plain http to our host', { Origin: 'http://esweet.test' }],
    ['another port', { Origin: 'https://esweet.test:8443' }],
    ['the opaque "null" origin', { Origin: 'null' }],
    ['a cross-site fetch with no Origin', { 'Sec-Fetch-Site': 'cross-site' }],
    ['a same-site (sibling subdomain) fetch with no Origin', { 'Sec-Fetch-Site': 'same-site' }],
    ['no Origin and no Sec-Fetch-Site (fail closed)', {}],
    ['our Origin but Sec-Fetch-Site cross-site', { Origin: SELF, 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses a POST from %s with FORBIDDEN', async (_case, headers) => {
    const res = await send('POST', headers);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN', field: null } });
  });
});
