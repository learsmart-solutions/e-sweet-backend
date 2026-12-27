import { z } from '@hono/zod-openapi';

/** An https link to a photo, or null for none. */
export const ImageUrl = z
  .url()
  .max(2048)
  .refine((url) => url.startsWith('https://'), 'Use an https:// link.')
  .nullable()
  .openapi({ description: 'An https link to the photo. Uploads come later.' });
