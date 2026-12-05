import { createRoute } from '@hono/zod-openapi';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { requireRole, requireStaff, staffAuthContext } from '../../http/staffSession';
import { SESSION_COOKIE } from './auth';
import { AcceptInviteBody, InviteBody, InviteResponse, SignInBody, StaffResponse } from './schemas';
import { acceptInvite, createInvite, signIn, signOut } from './service';

const cookieAuth = [{ staffSession: [] }];

const signInRoute = createRoute({
  method: 'post',
  path: '/auth/sign-in',
  tags: ['Staff'],
  summary: 'Sign in with email and password; sets the session cookie',
  request: { body: jsonBody(SignInBody) },
  responses: {
    200: {
      description: 'Signed in. The session is in an httpOnly cookie, never in the body.',
      content: { 'application/json': { schema: StaffResponse } },
    },
    401: errorResponse('INVALID_CREDENTIALS: unknown email or wrong password (same answer).'),
    403: errorResponse('FORBIDDEN: not sent from our own origin.'),
    422: errorResponse('VALIDATION_ERROR'),
    429: errorResponse('RATE_LIMITED: too many failed attempts for this email or network.'),
  },
});

const signOutRoute = createRoute({
  method: 'post',
  path: '/auth/sign-out',
  tags: ['Staff'],
  summary: 'End the session on the server and clear the cookie',
  security: cookieAuth,
  responses: {
    204: { description: 'Signed out (also when there was no session).' },
    403: errorResponse('FORBIDDEN: not sent from our own origin.'),
  },
});

// Built inside staffRoutes(): http/staffSession and this module import each other, so nothing
// from it may be called while the modules are still loading.
const meRoute = () =>
  createRoute({
    method: 'get',
    path: '/me',
    tags: ['Staff'],
    summary: 'The signed-in staff member',
    security: cookieAuth,
    middleware: [requireStaff()] as const,
    responses: {
      200: {
        description: 'Signed in.',
        content: { 'application/json': { schema: StaffResponse } },
      },
      401: errorResponse('UNAUTHENTICATED: no session, or it ended (12 h, 1 h idle, signed out).'),
    },
  });

const createInviteRoute = () =>
  createRoute({
    method: 'post',
    path: '/invites',
    tags: ['Staff'],
    summary: 'Admin: invite an email as kitchen, counter or dispatcher staff (valid 48 h)',
    security: cookieAuth,
    middleware: [requireStaff(), requireRole('admin')] as const,
    request: { body: jsonBody(InviteBody) },
    responses: {
      201: {
        description:
          'Invited. The token is in the response once and is never stored; a new invite to the ' +
          'same email cancels the previous one.',
        content: { 'application/json': { schema: InviteResponse } },
      },
      401: errorResponse('UNAUTHENTICATED'),
      403: errorResponse(
        'FORBIDDEN: not an admin, not sent from our own origin, or role is admin (field role).',
      ),
      409: errorResponse(
        'EMAIL_TAKEN: already staff. CONFLICT: another invite to this email was made at the same moment.',
      ),
      422: errorResponse('VALIDATION_ERROR'),
    },
  });

const acceptInviteRoute = createRoute({
  method: 'post',
  path: '/invites/accept',
  tags: ['Staff'],
  summary: 'Accept an invite: set name and password. Does not sign in.',
  request: { body: jsonBody(AcceptInviteBody) },
  responses: {
    201: {
      description: 'The staff account exists; sign in with the new password.',
      content: { 'application/json': { schema: StaffResponse } },
    },
    400: errorResponse('INVITE_INVALID: unknown, already used, replaced or expired.'),
    403: errorResponse('FORBIDDEN: not sent from our own origin.'),
    409: errorResponse('EMAIL_TAKEN: this email became staff another way.'),
    422: errorResponse('VALIDATION_ERROR'),
  },
});

/** Staff sign-in, session and invite routes, under /api/staff. */
export const staffRoutes = () => {
  const routes = createRouter();

  routes.openAPIRegistry.registerComponent('securitySchemes', 'staffSession', {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE,
  });

  // Nothing here may be cached by a browser or by Cloudflare; every write needs our origin.
  routes.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  routes.use('*', csrf());

  routes.openapi(signInRoute, async (c) => {
    const { email, password } = c.req.valid('json');
    const { staff, setCookies } = await signIn(await staffAuthContext(c), {
      email,
      password,
      // Cloudflare always sets it in front of the Worker; 'unknown' shares one strict bucket.
      ip: c.req.header('CF-Connecting-IP') ?? 'unknown',
      headers: c.req.raw.headers,
    });
    for (const cookie of setCookies) c.header('Set-Cookie', cookie, { append: true });
    return c.json({ staff }, 200);
  });

  routes.openapi(signOutRoute, async (c) => {
    const setCookies = await signOut(await staffAuthContext(c), c.req.raw.headers);
    for (const cookie of setCookies) c.header('Set-Cookie', cookie, { append: true });
    return c.body(null, 204);
  });

  routes.openapi(meRoute(), (c) => c.json({ staff: c.var.staff! }, 200));

  routes.openapi(createInviteRoute(), async (c) => {
    const { email, role } = c.req.valid('json');
    const result = await createInvite(await c.var.getDb(), c.var.staff!, {
      email,
      role,
      requestId: c.var.requestId,
    });
    return c.json(result, 201);
  });

  routes.openapi(acceptInviteRoute, async (c) => {
    const body = c.req.valid('json');
    const staff = await acceptInvite(await c.var.getDb(), { ...body, requestId: c.var.requestId });
    return c.json({ staff }, 201);
  });

  return routes;
};
