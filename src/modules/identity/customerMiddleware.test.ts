import { describe, expect, it } from 'vitest';
import { createApp } from '../../http/app';
import { requireCompleteProfile } from './customerMiddleware';
import type { Customer } from './customerService';

// requireCompleteProfile alone, with c.var.customer set by a stand-in for requireCustomer. The
// session lookup itself is covered by the integration tests.
const base: Customer = {
  id: 'c1',
  email: 'ada@esweet.test',
  firstName: 'Ada',
  lastName: 'Obi',
  phone: '+2348031234567',
  phoneVerifiedAt: null,
};

const appWith = (customer: Customer | undefined) =>
  createApp((api) => {
    api.use('/checkout-like', async (c, next) => {
      if (customer) c.set('customer', customer);
      await next();
    });
    api.use('/checkout-like', requireCompleteProfile());
    api.get('/checkout-like', (c) => c.json({ ok: true }));
  });

const get = (customer: Customer | undefined, requirePhoneVerified?: 'true' | 'false') =>
  appWith(customer).request(
    'https://esweet.test/api/checkout-like',
    {},
    {
      APP_ENV: 'local',
      ...(requirePhoneVerified ? { REQUIRE_PHONE_VERIFIED: requirePhoneVerified } : {}),
    },
  );

describe('requireCompleteProfile', () => {
  it('setting off (or unset): a complete profile passes before the phone is verified', async () => {
    expect((await get(base, 'false')).status).toBe(200);
    expect((await get(base)).status).toBe(200);
  });

  it('setting on: an unverified phone is PROFILE_INCOMPLETE; a verified one passes', async () => {
    const res = await get(base, 'true');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'PROFILE_INCOMPLETE', field: null } });

    expect((await get({ ...base, phoneVerifiedAt: new Date() }, 'true')).status).toBe(200);
  });

  it.each([
    ['no first name', { firstName: null }],
    ['no last name', { lastName: null }],
    ['no phone', { phone: null }],
  ])('refuses %s with PROFILE_INCOMPLETE (403), setting off', async (_label, change) => {
    const res = await get({ ...base, ...change }, 'false');

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'PROFILE_INCOMPLETE', field: null } });
  });

  it('fails closed: no customer on the request is UNAUTHENTICATED', async () => {
    expect((await get(undefined)).status).toBe(401);
  });
});
