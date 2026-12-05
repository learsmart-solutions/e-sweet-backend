import { z } from '@hono/zod-openapi';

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
