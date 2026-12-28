import { z } from '@hono/zod-openapi';
import { MAX_KOBO } from '../../shared/money';

export const MenuOptionSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    priceKobo: z
      .number()
      .int()
      .openapi({ description: "Integer kobo added to the dish's price; 0 for the default." }),
    available: z
      .boolean()
      .openapi({ description: 'False while sold out for the current Lagos day.' }),
  })
  .openapi('MenuOption');

export const OptionGroupSchema = z
  .object({
    id: z.uuid(),
    slug: z.string().openapi({ example: 'protein' }),
    label: z.string().openapi({ example: 'Protein' }),
    min: z.number().int().openapi({ description: 'Picks required: 0 means optional.' }),
    max: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Most picks allowed; null means no limit.' }),
    options: z.array(MenuOptionSchema),
  })
  .openapi('OptionGroup');

const CustomPlate = z.boolean().openapi({
  description:
    'True when the dish can be a portion on a custom plate (portionIds on an order line), at its ' +
    'extraPortionPriceKobo: once that price is set and above 0.',
});

export const MenuItemSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    priceKobo: z.number().int().openapi({ description: 'Integer kobo: ₦1,500 is 150000.' }),
    extraPortionPriceKobo: z.number().int().nullable().openapi({
      description:
        "One portion on another dish's plate, or on a custom plate. Null: the same as priceKobo.",
    }),
    customPlate: CustomPlate,
    badge: z.string().nullable(),
    category: z
      .string()
      .openapi({ description: 'The name of the category this item is listed under.' }),
    image: z.string().nullable(),
    needsPack: z.boolean().openapi({
      description: 'Whether a take-away pack is charged for each one (packUnitFeeKobo).',
    }),
    soldOutToday: z.boolean().openapi({
      description: 'Sold out for the current Lagos day. Clears itself at Lagos midnight.',
    }),
    optionGroups: z.array(OptionGroupSchema).openapi({
      description: 'Choices for this dish (e.g. Protein, Sides), in display order. Empty: none.',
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
            needsPack: true,
            soldOutToday: false,
            optionGroups: [
              {
                id: '5d0a8f3e-2c61-4b9e-8f27-1a3c5e7d9b02',
                slug: 'protein',
                label: 'Protein',
                min: 1,
                max: 1,
                options: [
                  {
                    id: '9e4b2d71-6f08-4c3a-a5e9-7b1d3f6c8a24',
                    name: 'Turkey',
                    priceKobo: 50000,
                    available: true,
                  },
                ],
              },
            ],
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

const ExtraPortionPrice = PriceKobo.nullable().openapi({
  description:
    "What one portion costs when it is added to another dish's plate at the counter, in kobo. " +
    "Null: the same as the dish's own price.",
});

export const NewMenuItemBody = z
  .strictObject({
    categoryId: z.uuid(),
    name: Name(80),
    slug: Slug.optional(),
    description: z.string().trim().max(500).default(''),
    priceKobo: PriceKobo,
    extraPortionPriceKobo: ExtraPortionPrice.default(null),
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
    extraPortionPriceKobo: ExtraPortionPrice.optional(),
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
    extraPortionPriceKobo: ExtraPortionPrice,
    customPlate: CustomPlate,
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

// ---- Admin: plate options ----

// A plate line carries at most 10 picks (checkout's CartLineSchema), so a min above 10 could never
// be met.
const MinPicks = z.number().int().min(0).max(10).openapi({
  description:
    'Picks required: 0 means optional. Protein is 1. At most 10, the picks one plate can carry.',
});
const MaxPicks = z
  .number()
  .int()
  .min(1)
  .max(20)
  .nullable()
  .openapi({ description: 'Most picks allowed; null means no limit. Protein is 1.' });
const maxNotBelowMin = {
  check: (body: { min?: number; max?: number | null }) =>
    body.max === undefined || body.max === null || body.max >= (body.min ?? 0),
  error: { message: 'The most picks cannot be fewer than the picks required.', path: ['max'] },
};

export const NewOptionGroupBody = z
  .strictObject({
    label: Name(40),
    slug: Slug.optional(),
    min: MinPicks.default(0),
    max: MaxPicks.default(null),
  })
  .refine(maxNotBelowMin.check, maxNotBelowMin.error)
  .refine((body) => body.slug !== undefined || slugify(body.label) !== '', {
    message: 'Give a label with letters or digits, or a slug.',
    path: ['label'],
  })
  .openapi('NewOptionGroup');
export type NewOptionGroup = z.input<typeof NewOptionGroupBody>;

export const OptionGroupPatchBody = z
  .strictObject({ label: Name(40).optional(), min: MinPicks.optional(), max: MaxPicks.optional() })
  .refine(atLeastOneField, ONE_FIELD)
  .refine(maxNotBelowMin.check, maxNotBelowMin.error)
  .openapi('OptionGroupPatch');
export type OptionGroupPatch = z.infer<typeof OptionGroupPatchBody>;

export const NewMenuOptionBody = z
  .strictObject({
    name: Name(60),
    slug: Slug.optional(),
    priceKobo: PriceKobo.openapi({ description: "Integer kobo added to the dish's price." }),
    sortOrder: SortOrder.default(0),
  })
  .refine(slugOrSluggableName.check, slugOrSluggableName.error)
  .openapi('NewMenuOption');
export type NewMenuOption = z.input<typeof NewMenuOptionBody>;

export const MenuOptionPatchBody = z
  .strictObject({
    name: Name(60).optional(),
    priceKobo: PriceKobo.optional(),
    sortOrder: SortOrder.optional(),
  })
  .refine(atLeastOneField, ONE_FIELD)
  .openapi('MenuOptionPatch');
export type MenuOptionPatch = z.infer<typeof MenuOptionPatchBody>;

export const MenuItemOptionGroupsBody = z
  .strictObject({
    groupIds: z
      .array(z.uuid())
      .max(10)
      .refine((ids) => new Set(ids).size === ids.length, 'List each group once.')
      .openapi({
        description:
          'Every group the dish offers, in the order the customer sees them. Replaces the list; [] takes them all off.',
      }),
  })
  .openapi('MenuItemOptionGroups');
export type MenuItemOptionGroups = z.infer<typeof MenuItemOptionGroupsBody>;

export const AdminMenuOptionSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    priceKobo: z.number().int(),
    sortOrder: z.number().int(),
    soldOutToday: z.boolean().openapi({ description: 'Clears itself at Lagos midnight.' }),
    archived: z.boolean(),
  })
  .openapi('AdminMenuOption');
export type AdminMenuOption = z.infer<typeof AdminMenuOptionSchema>;

export const AdminOptionGroupSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    label: z.string(),
    min: z.number().int(),
    max: z.number().int().nullable(),
    archived: z
      .boolean()
      .openapi({ description: 'Archived groups are off every dish and not required.' }),
    options: z.array(AdminMenuOptionSchema).openapi({ description: 'Archived ones included.' }),
    menuItemIds: z.array(z.uuid()).openapi({
      description:
        'The dishes this group is attached to. An archived group keeps its dishes, but none of them shows or requires it until it is restored.',
    }),
  })
  .openapi('AdminOptionGroup');
export type AdminOptionGroup = z.infer<typeof AdminOptionGroupSchema>;

export const AdminOptionGroupsSchema = z
  .object({ groups: z.array(AdminOptionGroupSchema) })
  .openapi('AdminOptionGroups');
export type AdminOptionGroups = z.infer<typeof AdminOptionGroupsSchema>;

export const MenuItemOptionGroupsSchema = z
  .object({ menuItemId: z.uuid(), groupIds: z.array(z.uuid()) })
  .openapi('MenuItemOptionGroupsResult');
export type MenuItemOptionGroupsResult = z.infer<typeof MenuItemOptionGroupsSchema>;
