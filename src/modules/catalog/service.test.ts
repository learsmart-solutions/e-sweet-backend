import { describe, expect, it } from 'vitest';
import type { MenuRow, OptionRow } from './repo';
import { buildMenu } from './service';

const row = (over: Partial<MenuRow>): MenuRow => ({
  categoryId: 'c1',
  categorySlug: 'rice',
  categoryName: 'Rice',
  categorySortOrder: 1,
  itemId: 'i1',
  itemSlug: 'jollof',
  name: 'Jollof',
  description: '',
  priceKobo: 250000,
  extraPortionPriceKobo: null,
  badge: null,
  imageUrl: null,
  needsPack: true,
  soldOutOn: null,
  ...over,
});

describe('buildMenu', () => {
  it('groups items under their category in the order given', () => {
    const menu = buildMenu(
      [
        row({ itemId: 'i1', itemSlug: 'a' }),
        row({ itemId: 'i2', itemSlug: 'b' }),
        row({ categoryId: 'c2', categorySlug: 'drinks', categoryName: 'Drinks', itemId: 'i3' }),
      ],
      '2026-12-05',
    );
    expect(menu.categories.map((c) => [c.slug, c.items.map((i) => i.slug)])).toEqual([
      ['rice', ['a', 'b']],
      ['drinks', ['jollof']],
    ]);
  });

  it('marks an item sold out only when its date is today in Lagos', () => {
    const menu = buildMenu(
      [
        row({ itemId: 'today', soldOutOn: '2026-12-05' }),
        row({ itemId: 'yesterday', soldOutOn: '2026-12-04' }),
        row({ itemId: 'tomorrow', soldOutOn: '2026-12-06' }),
        row({ itemId: 'never', soldOutOn: null }),
      ],
      '2026-12-05',
    );
    expect(menu.categories[0]!.items.map((i) => [i.id, i.soldOutToday])).toEqual([
      ['today', true],
      ['yesterday', false],
      ['tomorrow', false],
      ['never', false],
    ]);
  });

  it('offers a dish for custom plates only once a portion has a price above 0', () => {
    const menu = buildMenu(
      [null, 0, 60000].map((extraPortionPriceKobo) => row({ extraPortionPriceKobo })),
      '2026-12-05',
    );
    expect(menu.categories[0]!.items.map((i) => i.customPlate)).toEqual([false, false, true]);
  });

  it('says which items need a take-away pack', () => {
    const menu = buildMenu(
      [true, false].map((needsPack) => row({ needsPack })),
      '2026-12-05',
    );
    expect(menu.categories[0]!.items.map((i) => i.needsPack)).toEqual([true, false]);
  });

  it('returns no categories for an empty menu', () => {
    expect(buildMenu([], '2026-12-05')).toEqual({ categories: [] });
  });

  it('keeps prices as integer kobo', () => {
    expect(
      buildMenu([row({ priceKobo: 150000 })], '2026-12-05').categories[0]!.items[0]!.priceKobo,
    ).toBe(150000);
  });
});

const option = (over: Partial<OptionRow>): OptionRow => ({
  menuItemId: 'i1',
  groupId: 'g-protein',
  groupSlug: 'protein',
  groupLabel: 'Protein',
  minPicks: 1,
  maxPicks: 1,
  optionId: 'o-chicken',
  optionName: 'Chicken',
  priceKobo: 0,
  soldOutOn: null,
  ...over,
});

describe('buildMenu with plate options', () => {
  const TODAY = '2026-12-05';
  const itemsOf = (options: OptionRow[], rows = [row({})]) =>
    buildMenu(rows, TODAY, options).categories[0]!.items;

  it('an item with no groups has an empty optionGroups', () => {
    expect(itemsOf([])[0]!.optionGroups).toEqual([]);
  });

  it('puts options under their groups, in the order given', () => {
    const groups = itemsOf([
      option({}),
      option({ optionId: 'o-turkey', optionName: 'Turkey', priceKobo: 50000 }),
      option({
        groupId: 'g-sides',
        groupSlug: 'sides',
        groupLabel: 'Sides',
        minPicks: 0,
        maxPicks: 3,
        optionId: 'o-dodo',
        optionName: 'Dodo',
        priceKobo: 50000,
      }),
    ])[0]!.optionGroups;

    expect(groups).toEqual([
      {
        id: 'g-protein',
        slug: 'protein',
        label: 'Protein',
        min: 1,
        max: 1,
        options: [
          { id: 'o-chicken', name: 'Chicken', priceKobo: 0, available: true },
          { id: 'o-turkey', name: 'Turkey', priceKobo: 50000, available: true },
        ],
      },
      {
        id: 'g-sides',
        slug: 'sides',
        label: 'Sides',
        min: 0,
        max: 3,
        options: [{ id: 'o-dodo', name: 'Dodo', priceKobo: 50000, available: true }],
      },
    ]);
  });

  it('an option is unavailable only when sold out today in Lagos', () => {
    const options = itemsOf([
      option({ optionId: 'today', soldOutOn: TODAY }),
      option({ optionId: 'yesterday', soldOutOn: '2026-12-04' }),
    ])[0]!.optionGroups[0]!.options;

    expect(options.map((o) => [o.id, o.available])).toEqual([
      ['today', false],
      ['yesterday', true],
    ]);
  });

  describe('a dish whose required group cannot be filled today is sold out', () => {
    const sides = (over: Partial<OptionRow>) =>
      option({ groupId: 'g-sides', groupSlug: 'sides', groupLabel: 'Sides', minPicks: 0, ...over });

    it('every protein sold out today: the dish is sold out', () => {
      const item = itemsOf([
        option({ soldOutOn: TODAY }),
        option({ optionId: 'o-turkey', soldOutOn: TODAY }),
      ])[0]!;
      expect(item.soldOutToday).toBe(true);
    });

    it('a required group with no options at all: the dish is sold out', () => {
      expect(itemsOf([option({ optionId: null, optionName: null })])[0]!.soldOutToday).toBe(true);
    });

    it('one option left in a group that needs 2: on sale, since a pick can repeat (2× Chicken)', () => {
      const item = itemsOf([
        option({ minPicks: 2, maxPicks: 2 }),
        option({ minPicks: 2, maxPicks: 2, optionId: 'o-turkey', soldOutOn: TODAY }),
      ])[0]!;
      expect(item.soldOutToday).toBe(false);
    });

    it('one protein left: the dish is on sale', () => {
      const item = itemsOf([option({ soldOutOn: TODAY }), option({ optionId: 'o-turkey' })])[0]!;
      expect(item.soldOutToday).toBe(false);
    });

    it('proteins sold out yesterday are back today: on sale', () => {
      expect(itemsOf([option({ soldOutOn: '2026-12-04' })])[0]!.soldOutToday).toBe(false);
    });

    it('an optional group with every option sold out does not stop the dish', () => {
      const item = itemsOf([option({}), sides({ optionId: 'o-dodo', soldOutOn: TODAY })])[0]!;
      expect(item.soldOutToday).toBe(false);
    });

    it('only the dish the group is on is affected', () => {
      const items = itemsOf(
        [option({ menuItemId: 'i1', soldOutOn: TODAY })],
        [row({}), row({ itemId: 'i2', itemSlug: 'suya' })],
      );
      expect(items.map((i) => i.soldOutToday)).toEqual([true, false]);
    });
  });

  it('keeps a group with no options left, and a max of null (no limit)', () => {
    const groups = itemsOf([option({ maxPicks: null, optionId: null, optionName: null })])[0]!
      .optionGroups;

    expect(groups).toEqual([
      { id: 'g-protein', slug: 'protein', label: 'Protein', min: 1, max: null, options: [] },
    ]);
  });

  it('gives each item its own groups, and ignores groups of items not on the menu', () => {
    const items = itemsOf(
      [option({ menuItemId: 'i2' }), option({ menuItemId: 'gone' })],
      [row({ itemId: 'i1', itemSlug: 'a' }), row({ itemId: 'i2', itemSlug: 'b' })],
    );

    expect(items.map((i) => [i.id, i.optionGroups.length])).toEqual([
      ['i1', 0],
      ['i2', 1],
    ]);
  });
});
