import { describe, expect, it } from 'vitest';
import { AppError } from '../../shared/errors';
import type { QuoteInput } from './schemas';
import { priceCart, type PricingItem, type PricingStore } from './service';

const TODAY = '2026-12-07';
const JOLLOF = '11111111-1111-4111-8111-111111111111';
const COKE = '22222222-2222-4222-8222-222222222222';
const SUYA = '33333333-3333-4333-8333-333333333333';

const items: PricingItem[] = [
  {
    id: JOLLOF,
    name: 'Party jollof rice',
    priceKobo: 250000,
    needsPack: true,
    soldOutOn: null,
    listed: true,
  },
  { id: COKE, name: 'Coke', priceKobo: 50000, needsPack: false, soldOutOn: null, listed: true },
  { id: SUYA, name: 'Suya', priceKobo: 300000, needsPack: true, soldOutOn: null, listed: true },
];
const store: PricingStore = {
  open: true,
  paused: false,
  packUnitFeeKobo: 40000,
  deliveryFeeKobo: 100000,
};
const price = (
  input: QuoteInput,
  facts: { items?: PricingItem[]; store?: Partial<PricingStore> } = {},
) =>
  priceCart(input, {
    items: facts.items ?? items,
    store: { ...store, ...facts.store },
    today: TODAY,
  });

/** The AppError a call throws, or fails the test. */
const errorFrom = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
};

describe('priceCart', () => {
  it('prices from the menu: subtotal, one pack per unit of food, delivery fee, total', () => {
    const quote = price({
      fulfilmentType: 'delivery',
      items: [
        { menuItemId: JOLLOF, quantity: 2 },
        { menuItemId: COKE, quantity: 1 },
      ],
    });
    expect(quote).toEqual({
      fulfilmentType: 'delivery',
      lines: [
        {
          menuItemId: JOLLOF,
          name: 'Party jollof rice',
          unitPriceKobo: 250000,
          quantity: 2,
          lineTotalKobo: 500000,
          needsPack: true,
        },
        {
          menuItemId: COKE,
          name: 'Coke',
          unitPriceKobo: 50000,
          quantity: 1,
          lineTotalKobo: 50000,
          needsPack: false,
        },
      ],
      subtotalKobo: 550000,
      packCount: 2,
      packUnitFeeKobo: 40000,
      packFeeKobo: 80000,
      deliveryFeeKobo: 100000,
      discountKobo: 0,
      totalKobo: 730000,
    });
  });

  it('charges no delivery fee for pickup', () => {
    const quote = price({ fulfilmentType: 'pickup', items: [{ menuItemId: SUYA, quantity: 1 }] });
    expect(quote.deliveryFeeKobo).toBe(0);
    expect(quote.totalKobo).toBe(300000 + 40000);
  });

  it('counts no packs for drinks only', () => {
    const quote = price({ fulfilmentType: 'pickup', items: [{ menuItemId: COKE, quantity: 6 }] });
    expect(quote).toMatchObject({ packCount: 0, packFeeKobo: 0, totalKobo: 300000 });
  });

  it('keeps the lines in the order they were sent', () => {
    const quote = price({
      fulfilmentType: 'pickup',
      items: [
        { menuItemId: SUYA, quantity: 1 },
        { menuItemId: JOLLOF, quantity: 1 },
      ],
    });
    expect(quote.lines.map((l) => l.menuItemId)).toEqual([SUYA, JOLLOF]);
  });

  it('works with fees of zero (the launch delivery fee may be 0)', () => {
    const quote = price(
      { fulfilmentType: 'delivery', items: [{ menuItemId: JOLLOF, quantity: 1 }] },
      { store: { deliveryFeeKobo: 0, packUnitFeeKobo: 0 } },
    );
    expect(quote).toMatchObject({
      packCount: 1,
      packFeeKobo: 0,
      deliveryFeeKobo: 0,
      totalKobo: 250000,
    });
  });

  it('refuses a paused store', () => {
    const error = errorFrom(() =>
      price(
        { fulfilmentType: 'pickup', items: [{ menuItemId: JOLLOF, quantity: 1 }] },
        { store: { paused: true, open: false } },
      ),
    );
    expect(error.code).toBe('STORE_CLOSED');
  });

  it('refuses outside opening hours', () => {
    const error = errorFrom(() =>
      price(
        { fulfilmentType: 'pickup', items: [{ menuItemId: JOLLOF, quantity: 1 }] },
        { store: { open: false } },
      ),
    );
    expect(error.code).toBe('STORE_CLOSED');
  });

  it('refuses an item sold out today, naming its line', () => {
    const error = errorFrom(() =>
      price(
        {
          fulfilmentType: 'pickup',
          items: [
            { menuItemId: JOLLOF, quantity: 1 },
            { menuItemId: SUYA, quantity: 1 },
          ],
        },
        { items: items.map((i) => (i.id === SUYA ? { ...i, soldOutOn: TODAY } : i)) },
      ),
    );
    expect(error).toMatchObject({ code: 'ITEM_UNAVAILABLE', field: 'items.1.menuItemId' });
  });

  it('accepts an item that was sold out yesterday', () => {
    const quote = price(
      { fulfilmentType: 'pickup', items: [{ menuItemId: SUYA, quantity: 1 }] },
      { items: items.map((i) => (i.id === SUYA ? { ...i, soldOutOn: '2026-12-06' } : i)) },
    );
    expect(quote.subtotalKobo).toBe(300000);
  });

  it('refuses an archived item (or one in an archived category)', () => {
    const error = errorFrom(() =>
      price(
        { fulfilmentType: 'pickup', items: [{ menuItemId: COKE, quantity: 1 }] },
        { items: items.map((i) => (i.id === COKE ? { ...i, listed: false } : i)) },
      ),
    );
    expect(error).toMatchObject({ code: 'ITEM_UNAVAILABLE', field: 'items.0.menuItemId' });
  });

  it('refuses an item that is not on the menu at all', () => {
    const error = errorFrom(() =>
      price({
        fulfilmentType: 'pickup',
        items: [{ menuItemId: '99999999-9999-4999-8999-999999999999', quantity: 1 }],
      }),
    );
    expect(error).toMatchObject({ code: 'ITEM_UNAVAILABLE', field: 'items.0.menuItemId' });
  });

  it('checks the store before the items', () => {
    const error = errorFrom(() =>
      price(
        {
          fulfilmentType: 'pickup',
          items: [{ menuItemId: '99999999-9999-4999-8999-999999999999', quantity: 1 }],
        },
        { store: { paused: true, open: false } },
      ),
    );
    expect(error.code).toBe('STORE_CLOSED');
  });
});
