import { z } from '@hono/zod-openapi';

const text = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(1, `Enter the ${what}.`)
    .max(max, `The ${what} can be at most ${max} characters.`);

/** Trimmed; empty or only spaces is stored as null. */
const directions = z
  .string()
  .trim()
  .max(300, 'Directions can be at most 300 characters.')
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .openapi({ description: 'Landmarks or how to find it. Empty or null clears it.' });

const fields = {
  label: text(30, 'label').openapi({ description: 'A name for it, e.g. Home or Work.' }),
  street: text(200, 'street address'),
  area: text(100, 'area').openapi({ description: 'e.g. Sango Otta.' }),
  state: text(50, 'state').openapi({ description: 'e.g. Ogun.' }),
};

export const AddressBody = z
  .strictObject({
    ...fields,
    directions: directions.optional(),
    isDefault: z.boolean().optional().openapi({
      description: 'Make this the default. The first address is always the default.',
    }),
  })
  .openapi('NewAddress');

export const AddressPatchBody = z
  .strictObject({
    label: fields.label.optional(),
    street: fields.street.optional(),
    area: fields.area.optional(),
    state: fields.state.optional(),
    directions: directions.optional(),
    isDefault: z.boolean().optional().openapi({
      description: 'true makes it the default; false on the default leaves none.',
    }),
  })
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field.')
  .openapi('AddressPatch');

export const AddressIdParam = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

export const AddressSchema = z
  .object({
    id: z.uuid(),
    label: z.string(),
    street: z.string(),
    area: z.string(),
    state: z.string(),
    directions: z.string().nullable(),
    isDefault: z.boolean(),
    createdAt: z.string().openapi({ description: 'UTC, ISO 8601.' }),
    updatedAt: z.string().openapi({ description: 'UTC, ISO 8601.' }),
  })
  .openapi('Address');

export const AddressListSchema = z
  .object({ addresses: z.array(AddressSchema) })
  .openapi('AddressList', { description: 'The default first, then the newest.' });
