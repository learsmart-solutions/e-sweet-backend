import { z } from '@hono/zod-openapi';
import { emailSchema, passwordSchema } from '../common/schemas';
import { STAFF_ROLES } from './tables';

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

export const InviteBody = z
  .object({
    email: emailSchema,
    // Every role is accepted here so that "admin" is refused as FORBIDDEN, not as invalid.
    role: z.enum(STAFF_ROLES, 'Choose a staff role.'),
  })
  .openapi('StaffInviteCreate');

export const InviteResponse = z
  .object({
    invite: z.object({
      id: z.uuid(),
      email: z.string(),
      role: z.enum(STAFF_ROLES),
      expiresAt: z.iso.datetime(),
    }),
    token: z.string().openapi({
      description:
        'Shown once and never stored. The admin passes on the link /staff/accept-invite#token=<token>; ' +
        'in the fragment, it never reaches a server log.',
    }),
  })
  .openapi('StaffInvite');

export const AcceptInviteBody = z
  .object({
    token: z.string().min(1).max(128),
    name: z.string().trim().min(1, 'Enter your name.').max(100),
    password: passwordSchema,
  })
  .openapi('StaffInviteAccept');

export const MemberIdParam = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

export const MemberSchema = StaffSchema.extend({
  active: z.boolean().openapi({ description: 'false once deactivated: they cannot sign in.' }),
}).openapi('StaffMember');

export const MemberResponse = z.object({ member: MemberSchema }).openapi('StaffMemberResponse');

export const MemberListResponse = z
  .object({ members: z.array(MemberSchema) })
  .openapi('StaffMemberList');
