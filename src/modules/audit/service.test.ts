import { describe, expect, it } from 'vitest';
import { CHANGED, isPersonalKey, redact } from './service';

describe('isPersonalKey', () => {
  it.each([
    'name',
    'email',
    'Email',
    'EMAIL',
    'customerEmail',
    'phone',
    'phoneNumber',
    'customer_phone',
    'fullName',
    'firstName',
    'last_name',
    'recipientName',
    'address',
    'deliveryAddress',
    'Street',
    'streetLine2',
    'directions',
    'riderDirections',
  ])('treats %s as personal', (key) => {
    expect(isPersonalKey(key)).toBe(true);
  });

  it.each(['role', 'priceKobo', 'status', 'id', 'soldOutOn', 'action', 'count'])(
    'leaves %s alone',
    (key) => {
      expect(isPersonalKey(key)).toBe(false);
    },
  );
});

describe('redact', () => {
  it('replaces personal values at any depth and in arrays, whatever the key case', () => {
    expect(
      redact({
        role: 'kitchen',
        Email: 'a@b.ng',
        order: { customerEmail: 'c@d.ng', recipientName: 'Ada', deliveryAddress: { line1: 'x' } },
        people: [{ fullName: 'Ada Obi', phoneNumber: '08012345678', role: 'counter' }],
      }),
    ).toEqual({
      role: 'kitchen',
      Email: CHANGED,
      order: { customerEmail: CHANGED, recipientName: CHANGED, deliveryAddress: CHANGED },
      people: [{ fullName: CHANGED, phoneNumber: CHANGED, role: 'counter' }],
    });
  });

  it('keeps null and missing personal values as they are, so "cleared" stays visible', () => {
    expect(redact({ phone: null, email: undefined, priceKobo: 150000 })).toEqual({
      phone: null,
      email: undefined,
      priceKobo: 150000,
    });
  });
});
