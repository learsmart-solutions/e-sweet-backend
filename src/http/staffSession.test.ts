import { describe, expect, it } from 'vitest';
import type { Staff } from '../modules/identity';
import { createApp } from './app';
import { requireRole } from './staffSession';

// requireRole alone, with c.var.staff set by a stand-in for requireStaff. The session lookup
// itself is covered by the integration tests.
const appWith = (staff: { id: string; role: string } | undefined) =>
  createApp((api) => {
    api.use('/admin-only', async (c, next) => {
      if (staff) c.set('staff', { name: 'Test', email: 't@esweet.test', ...staff } as Staff);
      await next();
    });
    api.use('/admin-only', requireRole('admin'));
    api.get('/admin-only', (c) => c.json({ ok: true }));

    api.use('/kitchen-board', async (c, next) => {
      if (staff) c.set('staff', { name: 'Test', email: 't@esweet.test', ...staff } as Staff);
      await next();
    });
    api.use('/kitchen-board', requireRole('kitchen', 'admin'));
    api.get('/kitchen-board', (c) => c.json({ ok: true }));
  });

const env = { APP_ENV: 'local' };
const get = (staff: { id: string; role: string } | undefined, path: string) =>
  appWith(staff).request(`https://esweet.test/api${path}`, {}, env);

describe('requireRole', () => {
  it('lets a listed role through', async () => {
    expect((await get({ id: 'a1', role: 'admin' }, '/admin-only')).status).toBe(200);
    expect((await get({ id: 'k1', role: 'kitchen' }, '/kitchen-board')).status).toBe(200);
    expect((await get({ id: 'a1', role: 'admin' }, '/kitchen-board')).status).toBe(200);
  });

  it.each(['kitchen', 'counter', 'dispatcher'])(
    'refuses %s on an admin route with FORBIDDEN',
    async (role) => {
      const res = await get({ id: 'x1', role }, '/admin-only');

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN', field: null } });
    },
  );

  it('fails closed: no staff on the request is UNAUTHENTICATED', async () => {
    const res = await get(undefined, '/admin-only');

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  });

  it('fails closed: a role it does not know is FORBIDDEN, even for a lookalike', async () => {
    for (const role of ['', 'Admin', 'ADMIN', 'admin ', 'owner', 'rider', 'customer']) {
      expect((await get({ id: 'x1', role }, '/admin-only')).status).toBe(403);
    }
  });
});
