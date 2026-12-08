import { describe, expect, it } from 'vitest';
import { newOrderCode, requestHash } from './service';

describe('newOrderCode', () => {
  it('is ES- and six digits', () => {
    for (let i = 0; i < 200; i++) expect(newOrderCode()).toMatch(/^ES-[0-9]{6}$/);
  });

  it('is random, leading zeros included', () => {
    const codes = new Set(Array.from({ length: 500 }, () => newOrderCode()));
    expect(codes.size).toBeGreaterThan(490);
    // About 10% of codes start with 0; 500 draws without one would mean zeros are dropped.
    expect([...codes].some((code) => code.startsWith('ES-0'))).toBe(true);
  });
});

describe('requestHash', () => {
  const body = {
    fulfilmentType: 'delivery',
    items: [{ menuItemId: '11111111-1111-4111-8111-111111111111', quantity: 2 }],
    address: { street: '1 Allen Ave', area: 'Ikeja', state: 'Lagos' },
  };

  it('is 64 hex characters', async () => {
    expect(await requestHash(body)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores the order of keys', async () => {
    const reordered = {
      address: { state: 'Lagos', area: 'Ikeja', street: '1 Allen Ave' },
      items: [{ quantity: 2, menuItemId: '11111111-1111-4111-8111-111111111111' }],
      fulfilmentType: 'delivery',
    };
    expect(await requestHash(reordered)).toBe(await requestHash(body));
  });

  it('changes when anything that matters changes', async () => {
    const base = await requestHash(body);
    expect(
      await requestHash({
        ...body,
        items: [{ menuItemId: '11111111-1111-4111-8111-111111111111', quantity: 3 }],
      }),
    ).not.toBe(base);
    expect(await requestHash({ ...body, fulfilmentType: 'pickup' })).not.toBe(base);
    expect(await requestHash({ ...body, kitchenNote: 'no pepper' })).not.toBe(base);
  });

  it('keeps the order of items (a list, not a set)', async () => {
    const a = { id: '11111111-1111-4111-8111-111111111111', quantity: 1 };
    const b = { id: '22222222-2222-4222-8222-222222222222', quantity: 1 };
    expect(await requestHash({ items: [a, b] })).not.toBe(await requestHash({ items: [b, a] }));
  });
});
