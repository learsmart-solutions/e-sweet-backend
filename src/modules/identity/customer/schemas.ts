import { z } from '@hono/zod-openapi';
import { PROFILE_MISSING, PROFILE_NEXT_STEPS } from './profile';
import { emailSchema, passwordSchema } from '../common/schemas';

const SixDigitCode = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.');

/** Letters in any script, with the marks, spaces, apostrophes, hyphens and dots names use. */
const PersonName = z
  .string()
  .trim()
  .min(1, 'Enter a name.')
  .max(50, 'Names can be at most 50 characters.')
  .regex(/^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u, 'Use letters only.');

export const SignupBody = z
  .strictObject({ email: emailSchema, password: passwordSchema })
  .openapi('CustomerSignup');

export const VerifyEmailBody = z
  .strictObject({ email: emailSchema, code: SixDigitCode })
  .openapi('VerifyEmailRequest');

export const PasswordChangeBody = z
  .strictObject({
    // No composition rules: only the length cap that bounds the hashing work, as for login.
    currentPassword: z.string().min(1).max(128).optional().openapi({
      description: 'Required when the account has a password; left out to set a first password.',
    }),
    newPassword: passwordSchema,
  })
  .openapi('PasswordChangeRequest');

export const EmailOnlyBody = z.strictObject({ email: emailSchema }).openapi('EmailOnlyRequest');

export const LoginBody = z
  .strictObject({
    email: emailSchema,
    // No composition rules here: only the length cap that bounds the hashing work.
    password: z.string().min(1).max(128),
  })
  .openapi('LoginRequest');

export const GoogleBody = z
  .strictObject({ idToken: z.string().min(1).max(4096) })
  .openapi('GoogleSignInRequest');

export const VerifyResetCodeBody = z
  .strictObject({ email: emailSchema, code: SixDigitCode })
  .openapi('VerifyResetCodeRequest');

export const ResetTokenSchema = z
  .object({
    resetToken: z.string().openapi({
      description: 'Opaque. Works once, for this email only; send it to reset-password.',
    }),
    expiresInSeconds: z.number().int(),
  })
  .openapi('ResetToken');

export const ResetPasswordBody = z
  .strictObject({
    email: emailSchema,
    resetToken: z.string().min(1).max(128).optional().openapi({
      description: 'From verify-reset-code. Send this or code, not both.',
    }),
    code: SixDigitCode.optional().openapi({
      description: 'The emailed code: the one-step flow, kept until the site uses resetToken.',
    }),
    newPassword: passwordSchema,
  })
  .superRefine((body, ctx) => {
    if ((body.resetToken === undefined) === (body.code === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [body.code === undefined ? 'resetToken' : 'code'],
        message: 'Send resetToken or code, not both.',
      });
    }
  })
  .openapi('ResetPasswordRequest');

export const MePatchBody = z
  .strictObject({
    firstName: PersonName.optional(),
    lastName: PersonName.optional(),
    phone: z
      .string()
      .max(40)
      .optional()
      .openapi({ description: 'A Nigerian mobile number, e.g. 0803... or +234803...' }),
    referralCode: z
      .string()
      .max(32)
      .optional()
      .openapi({ description: "Another customer's code, shaped ABC-12X. Settable once." }),
  })
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field.')
  .openapi('MePatch');

export const START_STEPS = ['create_password', 'enter_password', 'use_google'] as const;
export type StartStep = (typeof START_STEPS)[number];

export const StartSchema = z
  .object({
    next: z.enum(START_STEPS).openapi({
      description:
        'create_password: no account, or one whose email was never verified (sign-up replaces ' +
        'it). enter_password: a verified account with a password. use_google: Google only.',
    }),
  })
  .openapi('AuthStart');

export const CodeSentSchema = z
  .object({
    status: z.enum(['verification_required', 'code_sent']),
    resendAvailableInSeconds: z.number().int(),
  })
  .openapi('CodeSent');

export const ProfileStatusSchema = z
  .object({
    complete: z.boolean(),
    missing: z.array(z.enum(PROFILE_MISSING)),
    nextStep: z.enum(PROFILE_NEXT_STEPS),
  })
  .openapi('ProfileStatus', {
    description:
      'Complete when both names and a phone are set. phoneVerified and verify_phone appear only ' +
      'while a verified phone is required (REQUIRE_PHONE_VERIFIED).',
  });

export const CustomerSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    emailVerified: z.boolean(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    phone: z.string().nullable().openapi({ description: 'Normalised +234..., or null.' }),
    phoneVerified: z.boolean(),
    providers: z.array(z.enum(['password', 'google'])),
    referralCodeSet: z.boolean(),
    prefill: z
      .object({ firstName: z.string().nullable(), lastName: z.string().nullable() })
      .nullable()
      .openapi({
        description: 'Names from Google to pre-fill the profile screen; null otherwise.',
      }),
    profile: ProfileStatusSchema,
  })
  .openapi('Customer');

export const AuthResultSchema = z.object({ user: CustomerSchema }).openapi('AuthResult');

export const PasswordResetSchema = z
  .object({ status: z.enum(['password_reset']) })
  .openapi('PasswordReset');
