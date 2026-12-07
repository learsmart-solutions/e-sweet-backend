import { describe, expect, it } from 'vitest';
import type { MenuRow } from './repo';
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
  badge: null,
  imageUrl: null,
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

  it('returns no categories for an empty menu', () => {
    expect(buildMenu([], '2026-12-05')).toEqual({ categories: [] });
  });

  it('keeps prices as integer kobo', () => {
    expect(
      buildMenu([row({ priceKobo: 150000 })], '2026-12-05').categories[0]!.items[0]!.priceKobo,
    ).toBe(150000);
  });
});
