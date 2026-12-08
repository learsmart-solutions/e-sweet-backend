import { z } from '@hono/zod-openapi';
import { MAX_KOBO } from '../../shared/money';

export const MenuItemSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    priceKobo: z.number().int().openapi({ description: 'Integer kobo: ₦1,500 is 150000.' }),
    badge: z.string().nullable(),
    category: z
      .string()
      .openapi({ description: 'The name of the category this item is listed under.' }),
    image: z.string().nullable(),
    soldOutToday: z.boolean().openapi({
      description: 'Sold out for the current Lagos day. Clears itself at Lagos midnight.',
    }),
  })
  .openapi('MenuItem');

export const MenuCategorySchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    items: z.array(MenuItemSchema),
  })
  .openapi('MenuCategory');

export const MenuSchema = z.object({ categories: z.array(MenuCategorySchema) }).openapi('Menu', {
  example: {
    categories: [
      {
        id: '3f1c9a52-0d7e-4b7a-9a43-6a1d2c8e5b10',
        slug: 'rice-dishes',
        name: 'Rice & Pasta',
        items: [
          {
            id: '8b2e4c17-5a39-4f0e-b6d1-2e9c7a40d3f5',
            slug: 'jollof-rice',
            name: 'Party jollof rice',
            description: 'Smoky party-style jollof, served with fried plantain.',
            priceKobo: 250000,
            badge: 'Bestseller',
            category: 'Rice & Pasta',
            image: null,
            soldOutToday: false,
          },
        ],
      },
    ],
  },
});

export type Menu = z.infer<typeof MenuSchema>;

// ---- Admin ----

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A URL-safe key from a name: accents dropped, lower case, words joined by hyphens. */
export const slugify = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');

const Slug = z
  .string()
  .max(60)
  .regex(SLUG, 'Use lower-case letters, digits and single hyphens.')
  .openapi({
    description: 'Set once, never changed. Made from the name when left out.',
    example: 'party-jollof-rice',
  });
const Name = (max: number) => z.string().trim().min(1).max(max);
const SortOrder = z.number().int().min(0).max(10_000);
const PriceKobo = z
  .number()
  .int()
  .min(0)
  .max(MAX_KOBO)
  .openapi({ description: 'Integer kobo: ₦1,500 is 150000.', example: 250000 });
const Badge = z.string().trim().min(1).max(30).nullable();
const ImageUrl = z
  .url()
  .max(2048)
  .refine((url) => url.startsWith('https://'), 'Use an https:// link.')
  .nullable()
  .openapi({ description: 'An https link to the photo. Uploads come later.' });

const atLeastOneField = (value: object) => Object.keys(value).length > 0;
const ONE_FIELD = { message: 'Send at least one field to change.' };
/** With no slug given, the name must leave something to make one from. */
const slugOrSluggableName = {
  check: (body: { slug?: string; name: string }) =>
    body.slug !== undefined || slugify(body.name) !== '',
  error: { message: 'Give a name with letters or digits, or a slug.', path: ['name'] },
};

export const IdParam = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

export const NewCategoryBody = z
  .strictObject({ name: Name(60), slug: Slug.optional(), sortOrder: SortOrder.default(0) })
  .refine(slugOrSluggableName.check, slugOrSluggableName.error)
  .openapi('NewCategory');
export type NewCategory = z.infer<typeof NewCategoryBody>;

export const CategoryPatchBody = z
  .strictObject({ name: Name(60).optional(), sortOrder: SortOrder.optional() })
  .refine(atLeastOneField, ONE_FIELD)
  .openapi('CategoryPatch');
export type CategoryPatch = z.infer<typeof CategoryPatchBody>;

const NeedsPack = z.boolean().openapi({
  description:
    'Whether each portion is charged a take-away pack. False for drinks, and for sides that go in ' +
    'the main dish’s pack.',
});

export const NewMenuItemBody = z
  .strictObject({
    categoryId: z.uuid(),
    name: Name(80),
    slug: Slug.optional(),
    description: z.string().trim().max(500).default(''),
    priceKobo: PriceKobo,
    badge: Badge.default(null),
    image: ImageUrl.default(null),
    sortOrder: SortOrder.default(0),
    needsPack: NeedsPack.default(true),
  })
  .refine(slugOrSluggableName.check, slugOrSluggableName.error)
  .openapi('NewMenuItem');
export type NewMenuItem = z.input<typeof NewMenuItemBody>;

export const MenuItemPatchBody = z
  .strictObject({
    categoryId: z.uuid().optional(),
    name: Name(80).optional(),
    description: z.string().trim().max(500).optional(),
    priceKobo: PriceKobo.optional(),
    badge: Badge.optional(),
    image: ImageUrl.optional(),
    sortOrder: SortOrder.optional(),
    needsPack: NeedsPack.optional(),
  })
  .refine(atLeastOneField, ONE_FIELD)
  .openapi('MenuItemPatch');
export type MenuItemPatch = z.infer<typeof MenuItemPatchBody>;

export const AdminCategorySchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    sortOrder: z.number().int(),
    archived: z.boolean(),
  })
  .openapi('AdminCategory');
export type AdminCategory = z.infer<typeof AdminCategorySchema>;

export const AdminMenuItemSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    categoryId: z.uuid(),
    name: z.string(),
    description: z.string(),
    priceKobo: z.number().int(),
    badge: z.string().nullable(),
    image: z.string().nullable(),
    sortOrder: z.number().int(),
    needsPack: NeedsPack,
    soldOutToday: z.boolean().openapi({ description: 'Clears itself at Lagos midnight.' }),
    archived: z.boolean(),
  })
  .openapi('AdminMenuItem');
export type AdminMenuItem = z.infer<typeof AdminMenuItemSchema>;

export const AdminMenuSchema = z
  .object({ categories: z.array(AdminCategorySchema), items: z.array(AdminMenuItemSchema) })
  .openapi('AdminMenu');
export type AdminMenu = z.infer<typeof AdminMenuSchema>;
