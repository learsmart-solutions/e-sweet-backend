import { z } from '@hono/zod-openapi';
import { STAFF_ROLES } from './tables';

/**
 * The UI's rules, enforced on the server: 8 to 128 characters, an uppercase letter, a special
 * character (anything that isn't a letter or digit), no spaces.
 */
export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters.')
  .max(128, 'Password must be at most 128 characters.')
  .refine((value) => /\p{Lu}/u.test(value), 'Password must contain an uppercase letter.')
  .refine((value) => /[^\p{L}\p{N}\s]/u.test(value), 'Password must contain a special character.')
  .refine((value) => !/\s/u.test(value), 'Password must not contain spaces.');

/** Trimmed and lower-cased, so the same address always finds the same account. */
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email address.').max(254));

export const SignInBody = z
  .object({
    email: emailSchema,
    // No composition rules here: only the length cap that bounds the hashing work.
    password: z.string().min(1).max(128),
  })
  .openapi('StaffSignIn');

export const StaffSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    email: z.string(),
    role: z.enum(STAFF_ROLES),
  })
  .openapi('Staff');

export const StaffResponse = z.object({ staff: StaffSchema }).openapi('StaffResponse');
