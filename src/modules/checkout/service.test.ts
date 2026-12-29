import { describe, expect, it } from 'vitest';
import { AppError } from '../../shared/errors';
import { CartLinesSchema, CounterLinesSchema, type QuoteInput } from './schemas';
import { priceCart, type PricingGroup, type PricingItem, type PricingStore } from './service';

const TODAY = '2026-12-07';
const JOLLOF = '11111111-1111-4111-8111-111111111111';
const COKE = '22222222-2222-4222-8222-222222222222';
const SUYA = '33333333-3333-4333-8333-333333333333';

const items: PricingItem[] = [
  {
    id: JOLLOF,
    name: 'Party jollof rice',
    priceKobo: 250000,
    extraPortionPriceKobo: null,
    needsPack: true,
    soldOutOn: null,
    listed: true,
    optionGroups: [],
  },
  {
    id: COKE,
    name: 'Coke',
    priceKobo: 50000,
    extraPortionPriceKobo: null,
    needsPack: false,
    soldOutOn: null,
    listed: true,
    optionGroups: [],
  },
  {
    id: SUYA,
    name: 'Suya',
    priceKobo: 300000,
    extraPortionPriceKobo: null,
    needsPack: true,
    soldOutOn: null,
    listed: true,
    optionGroups: [],
  },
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
          basePriceKobo: 250000,
          options: [],
          note: null,
          unitPriceKobo: 250000,
          quantity: 2,
          lineTotalKobo: 500000,
          needsPack: true,
        },
        {
          menuItemId: COKE,
          name: 'Coke',
          basePriceKobo: 50000,
          options: [],
          note: null,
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

// ---- Plate options ----------------------------------------------------------------------------

const PLATE = '44444444-4444-4444-8444-444444444444';
const opt = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CHICKEN = opt(1);
const TURKEY = opt(2);
const GOAT = opt(3);
const DODO = opt(11);
const MOIN = opt(12);
const EGG = opt(13);
const SLAW = opt(14);
const PEPPER = opt(21);

const protein: PricingGroup = {
  id: 'g-protein',
  label: 'Protein',
  min: 1,
  max: 1,
  options: [
    { id: CHICKEN, name: 'Chicken', priceKobo: 0, soldOutOn: null },
    { id: TURKEY, name: 'Turkey', priceKobo: 50000, soldOutOn: null },
    { id: GOAT, name: 'Goat meat', priceKobo: 70000, soldOutOn: null },
  ],
};
const sides: PricingGroup = {
  id: 'g-sides',
  label: 'Sides',
  min: 0,
  max: 3,
  options: [
    { id: DODO, name: 'Dodo', priceKobo: 50000, soldOutOn: null },
    { id: MOIN, name: 'Moin-moin', priceKobo: 100000, soldOutOn: null },
    { id: EGG, name: 'Boiled egg', priceKobo: 30000, soldOutOn: null },
    { id: SLAW, name: 'Coleslaw', priceKobo: 40000, soldOutOn: null },
  ],
};
/** Jollof plate: Protein (pick 1) and Sides (up to 3). Pepper sauce is on no group of it. */
const plate = (groups: PricingGroup[] = [protein, sides]): PricingItem => ({
  id: PLATE,
  name: 'Jollof plate',
  priceKobo: 250000,
  extraPortionPriceKobo: null,
  needsPack: true,
  soldOutOn: null,
  listed: true,
  optionGroups: groups,
});
const withPlate = (groups?: PricingGroup[]) => [...items, plate(groups)];
const platePrice = (
  lines: { optionIds?: string[]; quantity?: number; note?: string }[],
  groups?: PricingGroup[],
) =>
  price(
    {
      fulfilmentType: 'pickup',
      items: lines.map((l) => ({ menuItemId: PLATE, quantity: l.quantity ?? 1, ...l })),
    },
    { items: withPlate(groups) },
  );
const plateError = (optionIds: string[], groups?: PricingGroup[]) =>
  errorFrom(() => platePrice([{ optionIds }], groups));

describe('priceCart: plate options', () => {
  it('prices the plate as the dish plus its picks, times the quantity', () => {
    const quote = platePrice([{ optionIds: [TURKEY, DODO, MOIN], quantity: 2 }]);

    expect(quote.lines).toEqual([
      {
        menuItemId: PLATE,
        name: 'Jollof plate',
        basePriceKobo: 250000,
        options: [
          { id: TURKEY, groupLabel: 'Protein', name: 'Turkey', priceKobo: 50000 },
          { id: DODO, groupLabel: 'Sides', name: 'Dodo', priceKobo: 50000 },
          { id: MOIN, groupLabel: 'Sides', name: 'Moin-moin', priceKobo: 100000 },
        ],
        note: null,
        unitPriceKobo: 450000,
        quantity: 2,
        lineTotalKobo: 900000,
        needsPack: true,
      },
    ]);
    expect(quote).toMatchObject({ subtotalKobo: 900000, packCount: 2, totalKobo: 980000 });
  });

  it('a ₦0 default counts as a pick and adds nothing', () => {
    const quote = platePrice([{ optionIds: [CHICKEN] }]);
    expect(quote.lines[0]).toMatchObject({ unitPriceKobo: 250000, lineTotalKobo: 250000 });
  });

  it('lists picks in the menu’s order, whatever order they were sent in', () => {
    const quote = platePrice([{ optionIds: [MOIN, TURKEY, DODO] }]);
    expect(quote.lines[0]!.options.map((o) => o.name)).toEqual(['Turkey', 'Dodo', 'Moin-moin']);
  });

  it('the same dish on two lines with different picks: two lines, two prices', () => {
    const quote = platePrice([
      { optionIds: [CHICKEN] },
      { optionIds: [GOAT, EGG], note: 'Less pepper' },
    ]);

    expect(quote.lines.map((l) => [l.unitPriceKobo, l.note])).toEqual([
      [250000, null],
      [350000, 'Less pepper'],
    ]);
    expect(quote).toMatchObject({ subtotalKobo: 600000, packCount: 2 });
  });

  it('options add no pack: two plates are two packs, whatever the sides', () => {
    const quote = platePrice([{ optionIds: [TURKEY, DODO, MOIN, EGG] }, { optionIds: [CHICKEN] }]);
    expect(quote.packCount).toBe(2);
  });

  it('a dish with no groups: no picks is fine, an empty list is the same', () => {
    const none = price({ fulfilmentType: 'pickup', items: [{ menuItemId: SUYA, quantity: 1 }] });
    const empty = price({
      fulfilmentType: 'pickup',
      items: [{ menuItemId: SUYA, quantity: 1, optionIds: [] }],
    });
    expect(empty).toEqual(none);
  });

  it('a missing required pick is OPTIONS_INVALID on that line, naming the group', () => {
    const error = errorFrom(() =>
      price(
        {
          fulfilmentType: 'pickup',
          items: [
            { menuItemId: SUYA, quantity: 1 },
            { menuItemId: PLATE, quantity: 1, optionIds: [DODO] },
          ],
        },
        { items: withPlate() },
      ),
    );
    expect(error).toMatchObject({ code: 'OPTIONS_INVALID', field: 'items.1.optionIds' });
    expect(error.message).toContain('Protein');
  });

  it('a line with no optionIds at all still needs the required pick', () => {
    expect(plateError([]).code).toBe('OPTIONS_INVALID');
    expect(errorFrom(() => platePrice([{}])).code).toBe('OPTIONS_INVALID');
  });

  it('more picks than a group allows is OPTIONS_INVALID; exactly the most is fine', () => {
    expect(plateError([TURKEY, GOAT]).message).toContain('Protein');
    expect(plateError([CHICKEN, DODO, MOIN, EGG, SLAW]).message).toContain('Sides');
    expect(platePrice([{ optionIds: [CHICKEN, DODO, MOIN, EGG] }]).lines).toHaveLength(1);
  });

  it('a group with no limit takes any number; a group with min 0 takes none', () => {
    const extras: PricingGroup = { ...sides, id: 'g-extras', label: 'Extras', max: null };
    const quote = platePrice([{ optionIds: [DODO, MOIN, EGG, SLAW] }], [extras]);
    expect(quote.lines[0]!.unitPriceKobo).toBe(250000 + 50000 + 100000 + 30000 + 40000);
    expect(platePrice([{ optionIds: [] }], [extras]).lines[0]!.unitPriceKobo).toBe(250000);
  });

  it('an option from no group of this dish, or an unknown id, is OPTIONS_INVALID', () => {
    expect(plateError([CHICKEN, PEPPER]).code).toBe('OPTIONS_INVALID');
    // Sides exist, but this dish offers only Protein.
    expect(plateError([CHICKEN, DODO], [protein]).code).toBe('OPTIONS_INVALID');
  });

  it('an option sold out today is ITEM_UNAVAILABLE on that line; yesterday’s is fine', () => {
    const soldOut = (date: string): PricingGroup => ({
      ...protein,
      options: protein.options.map((o) => (o.id === TURKEY ? { ...o, soldOutOn: date } : o)),
    });

    const error = plateError([TURKEY], [soldOut(TODAY), sides]);
    expect(error).toMatchObject({ code: 'ITEM_UNAVAILABLE', field: 'items.0.optionIds' });
    expect(error.message).toContain('Turkey');
    expect(
      platePrice([{ optionIds: [TURKEY] }], [soldOut('2026-12-06'), sides]).lines,
    ).toHaveLength(1);
  });

  it('a required group with every option sold out makes the dish unorderable', () => {
    const allGone: PricingGroup = {
      ...protein,
      options: protein.options.map((o) => ({ ...o, soldOutOn: TODAY })),
    };
    expect(plateError([CHICKEN], [allGone, sides]).code).toBe('ITEM_UNAVAILABLE');
  });

  it('a total past the money limit through option prices is the usual bag-too-large error', () => {
    const pricey: PricingGroup = {
      ...protein,
      options: [{ id: CHICKEN, name: 'Gold chicken', priceKobo: 9_000_000_000, soldOutOn: null }],
    };
    const error = errorFrom(() => platePrice([{ optionIds: [CHICKEN], quantity: 50 }], [pricey]));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', field: 'items' });
  });

  it('keeps the trimmed note on its line; an empty one is null', () => {
    const quote = platePrice([
      { optionIds: [CHICKEN], note: '  Less pepper  ' },
      { optionIds: [CHICKEN], note: '   ' },
    ]);
    expect(quote.lines.map((l) => l.note)).toEqual(['Less pepper', null]);
  });
});

describe('priceCart: a plate that would cost nothing', () => {
  it('refuses a ₦0 dish with only ₦0 picks as unavailable (orders need a price above ₦0)', () => {
    const free = { ...plate([protein]), priceKobo: 0 };
    const error = errorFrom(() =>
      price(
        {
          fulfilmentType: 'pickup',
          items: [{ menuItemId: PLATE, quantity: 1, optionIds: [CHICKEN] }],
        },
        { items: [...items, free] },
      ),
    );
    expect(error).toMatchObject({ code: 'ITEM_UNAVAILABLE', field: 'items.0.menuItemId' });
  });

  it('a repeated pick is another portion: charged again and listed next to the first', () => {
    const quote = platePrice([{ optionIds: [DODO, CHICKEN, DODO], quantity: 2 }]);
    expect(quote.lines[0]!.options.map((o) => o.name)).toEqual(['Chicken', 'Dodo', 'Dodo']);
    expect(quote.lines[0]).toMatchObject({ unitPriceKobo: 350000, lineTotalKobo: 700000 });
  });

  it("counts every portion toward the group's max", () => {
    expect(plateError([CHICKEN, CHICKEN])).toMatchObject({
      code: 'OPTIONS_INVALID',
      field: 'items.0.optionIds',
    });
    expect(plateError([CHICKEN, DODO, DODO, MOIN, EGG])).toMatchObject({ code: 'OPTIONS_INVALID' });

    const proteins = { ...protein, max: 3 };
    const quote = platePrice([{ optionIds: [TURKEY, CHICKEN, TURKEY] }], [proteins, sides]);
    expect(quote.lines[0]!.options.map((o) => o.name)).toEqual(['Chicken', 'Turkey', 'Turkey']);
    expect(quote.lines[0]!.unitPriceKobo).toBe(350000);
  });

  it('a sold-out option is refused however many portions are picked', () => {
    const soldOutDodo = {
      ...sides,
      options: sides.options.map((o) => (o.id === DODO ? { ...o, soldOutOn: TODAY } : o)),
    };
    expect(plateError([CHICKEN, DODO, DODO], [protein, soldOutDodo])).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
      field: 'items.0.optionIds',
    });
  });

  it('prices a ₦0 dish once a pick costs something', () => {
    const free = { ...plate([protein]), priceKobo: 0 };
    const quote = price(
      {
        fulfilmentType: 'pickup',
        items: [{ menuItemId: PLATE, quantity: 1, optionIds: [TURKEY] }],
      },
      { items: [...items, free] },
    );
    expect(quote.lines[0]!.unitPriceKobo).toBe(50000);
  });
});

describe('counter lines: own pack and extra portions', () => {
  const at = (line: object, facts: Parameters<typeof price>[1] = {}) =>
    price(
      { fulfilmentType: 'pickup', items: [{ menuItemId: JOLLOF, quantity: 1, ...line }] },
      facts,
    );

  it('counts no pack for a line whose customer brought their own, and packs the rest', () => {
    const quote = price({
      fulfilmentType: 'pickup',
      items: [
        { menuItemId: JOLLOF, quantity: 2, ownPack: true },
        { menuItemId: SUYA, quantity: 1 },
      ],
    });
    expect(quote.lines.map((l) => l.needsPack)).toEqual([false, true]);
    expect(quote).toMatchObject({ packCount: 1, packFeeKobo: 40000, totalKobo: 840000 });
  });

  it('packs as usual when ownPack is false, and never adds one to a drink', () => {
    expect(at({ ownPack: false }).packCount).toBe(1);
    expect(at({ menuItemId: COKE, ownPack: false }).packCount).toBe(0);
  });

  it("charges each extra portion at its dish's price, in the same pack", () => {
    const quote = at({ extraPortionIds: [SUYA, SUYA], quantity: 2 });
    const suya = { id: SUYA, groupLabel: 'Extra portion', name: 'Suya', priceKobo: 300000 };
    expect(quote.lines[0]).toMatchObject({
      basePriceKobo: 250000,
      options: [suya, suya],
      unitPriceKobo: 850000,
      lineTotalKobo: 1700000,
    });
    expect(quote.packCount).toBe(2);
  });

  it('uses the extra portion price when one is set, and only for the extra', () => {
    const menu = items.map((i) => (i.id === SUYA ? { ...i, extraPortionPriceKobo: 100000 } : i));
    expect(at({ extraPortionIds: [SUYA] }, { items: menu }).lines[0]!.unitPriceKobo).toBe(350000);
    expect(at({ menuItemId: SUYA }, { items: menu }).lines[0]!.unitPriceKobo).toBe(300000);
    const free = items.map((i) => (i.id === SUYA ? { ...i, extraPortionPriceKobo: 0 } : i));
    expect(at({ extraPortionIds: [SUYA] }, { items: free }).lines[0]!.unitPriceKobo).toBe(250000);
  });

  it("needs none of the extra dish's own required picks", () => {
    const protein: PricingGroup = {
      id: '44444444-4444-4444-8444-444444444444',
      label: 'Protein',
      min: 1,
      max: 1,
      options: [],
    };
    const menu = items.map((i) => (i.id === SUYA ? { ...i, optionGroups: [protein] } : i));
    expect(at({ extraPortionIds: [SUYA] }, { items: menu }).lines[0]!.options).toHaveLength(1);
  });

  it('refuses an extra portion that is sold out today, archived or unknown', () => {
    const withSuya = (over: Partial<PricingItem>) =>
      items.map((i) => (i.id === SUYA ? { ...i, ...over } : i));
    for (const menu of [
      withSuya({ soldOutOn: TODAY }),
      withSuya({ listed: false }),
      items.filter((i) => i.id !== SUYA),
    ]) {
      const error = errorFrom(() => at({ extraPortionIds: [SUYA] }, { items: menu }));
      expect(error.code).toBe('ITEM_UNAVAILABLE');
      expect(error.field).toBe('items.0.extraPortionIds');
    }
  });

  it('is read from counter lines only: a web cart line drops both fields', () => {
    const lines = [{ menuItemId: JOLLOF, quantity: 1, ownPack: true, extraPortionIds: [SUYA] }];
    expect(CounterLinesSchema.parse(lines)).toEqual(lines);
    expect(CartLinesSchema.parse(lines)).toEqual([{ menuItemId: JOLLOF, quantity: 1 }]);
  });
});

describe('priceCart: custom plates', () => {
  const SPAG = '55555555-5555-4555-8555-555555555555';
  // Jollof (₦600 a portion) with Protein and Sides, spaghetti (₦1,700) sharing Sides, suya with no
  // portion price.
  const optional = { ...protein, min: 0, max: null };
  const jollof: PricingItem = { ...plate([optional, sides]), extraPortionPriceKobo: 60000 };
  const spag: PricingItem = {
    ...plate([sides]),
    id: SPAG,
    name: 'Spaghetti',
    priceKobo: 350000,
    extraPortionPriceKobo: 170000,
  };
  const built = (
    over: Partial<QuoteInput['items'][number]> = {},
    menu = [...items, jollof, spag],
  ) =>
    price(
      {
        fulfilmentType: 'pickup',
        items: [{ menuItemId: PLATE, quantity: 1, portionIds: [PLATE, SPAG, SPAG], ...over }],
      },
      { items: menu },
    );
  const portion = (id: string, name: string, priceKobo: number) => ({
    id,
    groupLabel: 'Portion',
    name,
    priceKobo,
  });

  it('charges every portion at its portion price, picks on top, in one pack', () => {
    const quote = built({ portionIds: [SPAG, PLATE, SPAG], optionIds: [TURKEY, TURKEY, DODO] });
    expect(quote.lines[0]).toMatchObject({
      menuItemId: PLATE,
      name: 'Custom plate',
      basePriceKobo: 0,
      unitPriceKobo: 60000 + 2 * 170000 + 2 * 50000 + 50000,
      needsPack: true,
    });
    expect(quote.lines[0]!.options.map((o) => o.name)).toEqual([
      'Spaghetti',
      'Spaghetti',
      'Jollof plate',
      'Turkey',
      'Turkey',
      'Dodo',
    ]);
    expect(quote.lines[0]!.options[0]).toEqual(portion(SPAG, 'Spaghetti', 170000));
    expect(quote).toMatchObject({ packCount: 1, packFeeKobo: 40000 });
  });

  it('packs per plate, and none when the counter says the customer brought one', () => {
    expect(built({ quantity: 2 })).toMatchObject({ packCount: 2, subtotalKobo: 800000 });
    expect(built({ ownPack: true }).packCount).toBe(0);
  });

  it('leaves an ordinary line of the same dish at its full price', () => {
    for (const portionIds of [undefined, null]) {
      expect(built({ portionIds }).lines[0]).toMatchObject({
        name: 'Jollof plate',
        unitPriceKobo: 250000,
      });
    }
  });

  it('counts a group two dishes share once, and keeps its limits', () => {
    expect(built({ optionIds: [DODO, MOIN, EGG] }).lines[0]!.unitPriceKobo).toBe(580000);
    const tooMany = errorFrom(() => built({ optionIds: [DODO, MOIN, EGG, SLAW] }));
    expect(tooMany).toMatchObject({ code: 'OPTIONS_INVALID', field: 'items.0.optionIds' });
    // Spaghetti alone offers no protein.
    const wrong = errorFrom(() =>
      built({ menuItemId: SPAG, portionIds: [SPAG], optionIds: [TURKEY] }),
    );
    expect(wrong.code).toBe('OPTIONS_INVALID');
  });

  it('refuses a dish that is sold out, off the menu, unknown or has no portion price', () => {
    const withSpag = (over: Partial<PricingItem>) => [...items, jollof, { ...spag, ...over }];
    for (const menu of [
      withSpag({ soldOutOn: TODAY }),
      withSpag({ listed: false }),
      withSpag({ extraPortionPriceKobo: null }),
      withSpag({ extraPortionPriceKobo: 0 }),
      [...items, jollof],
    ]) {
      expect(errorFrom(() => built({}, menu))).toMatchObject({
        code: 'ITEM_UNAVAILABLE',
        field: 'items.0.portionIds',
      });
    }
  });

  it('refuses a menuItemId that is not on the plate', () => {
    expect(errorFrom(() => built({ menuItemId: JOLLOF }))).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'items.0.portionIds',
    });
  });

  it('takes a plate of picks alone, with no dish charged, in one pack', () => {
    const quote = built({ portionIds: [], optionIds: [TURKEY, DODO, TURKEY] });
    expect(quote.lines[0]).toMatchObject({
      menuItemId: PLATE,
      name: 'Custom plate',
      basePriceKobo: 0,
      unitPriceKobo: 2 * 50000 + 50000,
      needsPack: true,
    });
    expect(quote.lines[0]!.options.map((o) => o.name)).toEqual(['Turkey', 'Turkey', 'Dodo']);
    expect(quote.packCount).toBe(1);
    expect(built({ portionIds: [], optionIds: [TURKEY], ownPack: true }).packCount).toBe(0);
  });

  it('sells picks alone while the dish is sold out, and sides without a required protein', () => {
    const strict = {
      ...plate([{ ...protein, min: 1 }, sides]),
      extraPortionPriceKobo: 60000,
      soldOutOn: TODAY,
    };
    const quote = built({ portionIds: [], optionIds: [DODO] }, [...items, strict]);
    expect(quote.lines[0]!.unitPriceKobo).toBe(50000);
  });

  it('refuses picks alone when there are none, too many, or the dish does not offer them', () => {
    for (const optionIds of [undefined, [], [DODO, MOIN, EGG, SLAW], [CHICKEN, SUYA]]) {
      expect(errorFrom(() => built({ portionIds: [], optionIds }))).toMatchObject({
        code: 'OPTIONS_INVALID',
        field: 'items.0.optionIds',
      });
    }
    for (const over of [{ listed: false }, { extraPortionPriceKobo: null }]) {
      const menu = [...items, { ...jollof, ...over }];
      expect(errorFrom(() => built({ portionIds: [], optionIds: [TURKEY] }, menu))).toMatchObject({
        code: 'ITEM_UNAVAILABLE',
        field: 'items.0.portionIds',
      });
    }
  });

  it('is read from web and counter lines alike, up to 10 portions', () => {
    const line = (n: number) => [
      { menuItemId: PLATE, quantity: 1, portionIds: Array.from({ length: n }, () => PLATE) },
    ];
    expect(CartLinesSchema.parse(line(2))).toEqual(line(2));
    expect(CounterLinesSchema.parse(line(10))).toEqual(line(10));
    expect(CartLinesSchema.parse(line(0))).toEqual(line(0));
    expect(CartLinesSchema.safeParse(line(11)).success).toBe(false);
  });
});

describe('cart lines (schema)', () => {
  const line = (over: object) => ({ menuItemId: PLATE, quantity: 1, ...over });
  const parse = (lines: object[]) => CartLinesSchema.safeParse(lines);

  it('allows the same dish on several lines', () => {
    expect(parse([line({ optionIds: [CHICKEN] }), line({ optionIds: [GOAT] })]).success).toBe(true);
  });

  it('allows the same option twice in one line (two portions)', () => {
    expect(parse([line({ optionIds: [DODO, DODO] })]).success).toBe(true);
  });

  it('refuses more than 10 picks on a line, and ids that are not UUIDs', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => opt(100 + i));
    expect(parse([line({ optionIds: eleven })]).success).toBe(false);
    expect(parse([line({ optionIds: ['turkey'] })]).success).toBe(false);
  });

  it('refuses a note over 140 characters (after trimming)', () => {
    expect(parse([line({ note: 'x'.repeat(141) })]).success).toBe(false);
    expect(parse([line({ note: ` ${'x'.repeat(140)} ` })]).success).toBe(true);
  });

  it('treats null picks and a null note as none', () => {
    const parsed = parse([line({ optionIds: null, note: null })]);
    expect(parsed.success).toBe(true);
    const quote = price(
      { fulfilmentType: 'pickup', items: parsed.data! },
      { items: withPlate([sides]) },
    );
    expect(quote.lines[0]).toMatchObject({ options: [], note: null, unitPriceKobo: 250000 });
  });

  it('still refuses more than 30 lines', () => {
    expect(parse(Array.from({ length: 31 }, () => line({}))).success).toBe(false);
  });
});
