// SAMPLE data for local and staging. Made up so the front end has something to show; replace
// with the real menu, prices and hours before launch. Prices are in kobo (₦1,500 = 150000).
import type { CategorySeed, ItemSeed } from '../../src/modules/catalog';
import type { OpeningHours } from '../../src/modules/settings';

export const categories: CategorySeed[] = [
  { slug: 'rice-dishes', name: 'Rice & Pasta', sortOrder: 1 },
  { slug: 'soups-swallow', name: 'Swallow & Soup', sortOrder: 2 },
  { slug: 'grills-protein', name: 'Grills', sortOrder: 3 },
  { slug: 'sides', name: 'Sides', sortOrder: 4 },
  { slug: 'drinks', name: 'Drinks', sortOrder: 5 },
];

type Row = [slug: string, name: string, description: string, naira: number, badge?: string];

// One list per category; the position in the list is the display order.
const rows: Record<string, Row[]> = {
  'rice-dishes': [
    [
      'jollof-rice',
      'Party jollof rice',
      'Smoky party-style jollof, served with fried plantain.',
      2500,
      'Bestseller',
    ],
    ['fried-rice', 'Fried rice', 'Vegetable fried rice with liver and peppers.', 2700],
    [
      'ofada-rice',
      'Ofada rice & ayamase',
      'Local ofada rice with green pepper stew.',
      3500,
      'Spicy',
    ],
    ['coconut-rice', 'Coconut rice', 'Creamy coconut rice with prawns.', 3200, 'New'],
  ],
  'soups-swallow': [
    [
      'egusi-soup',
      'Egusi soup',
      'Melon seed soup with assorted meat. Choose your swallow.',
      3800,
      'Bestseller',
    ],
    ['efo-riro', 'Efo riro', 'Rich spinach stew with stockfish and goat meat.', 3600],
    ['okra-soup', 'Okra soup', 'Fresh okra soup with prawns and beef.', 3500],
    ['pounded-yam', 'Pounded yam (extra)', 'One extra wrap of smooth pounded yam.', 1200],
  ],
  'grills-protein': [
    ['suya-beef', 'Beef suya', 'Spiced grilled beef with onions and yaji.', 3000, 'Spicy'],
    [
      'grilled-chicken',
      'Grilled chicken',
      'Half chicken marinated and grilled over charcoal.',
      4500,
      'Bestseller',
    ],
    [
      'peppered-turkey',
      'Peppered turkey',
      'Turkey wing tossed in hot pepper sauce.',
      4000,
      'Spicy',
    ],
    ['grilled-fish', 'Grilled tilapia', 'Whole tilapia with pepper and onion sauce.', 5500],
  ],
  sides: [
    ['fried-plantain', 'Fried plantain', 'Ripe plantain, fried golden.', 800],
    ['moin-moin', 'Moin moin', 'Steamed bean pudding with egg.', 1000],
    ['coleslaw', 'Coleslaw', 'Creamy cabbage and carrot slaw.', 700],
  ],
  drinks: [
    ['chapman', 'Chapman', 'Chilled fruity Chapman, 40cl.', 1500, 'Bestseller'],
    ['zobo', 'Zobo', 'Hibiscus drink with ginger and pineapple, 40cl.', 1000],
    ['water', 'Bottled water', '75cl.', 400],
  ],
};

// Drinks need no pack. Sides take a pack until the owner confirms whether they share the main
// dish's pack, so a side-only order still pays for one.
const NO_PACK = new Set(['drinks']);

export const menuItems: ItemSeed[] = Object.entries(rows).flatMap(([categorySlug, list]) =>
  list.map(([slug, name, description, naira, badge], index) => ({
    slug,
    categorySlug,
    name,
    description,
    priceKobo: naira * 100,
    badge: badge ?? null,
    imageUrl: null,
    sortOrder: index + 1,
    needsPack: !NO_PACK.has(categorySlug),
  })),
);

const weekday = { open: '10:00', close: '21:00' };
export const storeSettings = {
  packUnitFeeKobo: 40000,
  deliveryFeeKobo: 100000,
  openingHours: {
    sun: { open: '12:00', close: '20:00' },
    mon: weekday,
    tue: weekday,
    wed: weekday,
    thu: weekday,
    fri: { open: '10:00', close: '22:00' },
    sat: { open: '10:00', close: '22:00' },
  } satisfies OpeningHours,
};
