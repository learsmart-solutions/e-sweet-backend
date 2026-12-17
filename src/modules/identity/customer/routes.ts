import { createRoute } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import { csrf } from '../../../http/csrf';
import { createRouter, errorResponse, jsonBody, type AppEnv } from '../../../http/openapi';
import { googleClientIdOf } from '../../../shared/config';
import { CUSTOMER_SESSION_COOKIE } from './auth';
import { customerContext, requireCustomer } from './middleware';
import {
  AuthResultSchema,
  CodeSentSchema,
  CustomerSchema,
  EmailOnlyBody,
  GoogleBody,
  LoginBody,
  MePatchBody,
  PasswordResetSchema,
  PhoneCodeBody,
  ResetPasswordBody,
  ResetTokenSchema,
  SignupBody,
  StartSchema,
  VerifyEmailBody,
  VerifyResetCodeBody,
} from './schemas';
import {
  forgotPassword,
  getCustomerView,
  googleSignIn,
  logIn,
  logOut,
  resendCode,
  resetPassword,
  signUp,
  startSignIn,
  updateProfile,
  verifyEmail,
  verifyResetCode,
  type RequestFacts,
} from './service';
import type { EmailSender } from './email';
import { sendPhoneCode, verifyPhoneCode } from './phone-verification';
import type { SmsSender } from './sms';
import type { GoogleIdTokenVerifier } from './google';

/** Outside services, resolved per request from the Worker's env (fakes in tests). */
export type CustomerDeps = {
  email: (env: unknown) => EmailSender;
  google: (env: unknown) => GoogleIdTokenVerifier;
  sms: (env: unknown) => SmsSender;
};

const sessionAuth = [{ customerSession: [] }];
const tags = ['Customer sign-in'];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const forbidden = errorResponse('FORBIDDEN: not sent from one of our origins.');
const invalid = errorResponse('VALIDATION_ERROR');
const limited = errorResponse('RATE_LIMITED, with Retry-After in seconds.');

const signupRoute = createRoute({
  method: 'post',
  path: '/auth/signup',
  tags,
  summary: 'Create an email and password account and email a 6-digit code (no session yet)',
  request: { body: jsonBody(SignupBody) },
  responses: {
    200: json(CodeSentSchema, 'Account created (or an unverified one replaced); code sent.'),
    403: forbidden,
    409: errorResponse(
      'EMAIL_TAKEN: a verified account with a password. USE_GOOGLE: it signs in with Google.',
    ),
    422: invalid,
    429: limited,
    503: errorResponse('DEPENDENCY_UNAVAILABLE: the email could not be sent; resend later.'),
  },
});

const verifyRoute = createRoute({
  method: 'post',
  path: '/auth/verify-email',
  tags,
  summary: 'Enter the emailed code: verifies the email and signs in',
  request: { body: jsonBody(VerifyEmailBody) },
  responses: {
    200: json(AuthResultSchema, 'Signed in; the session is in an httpOnly cookie.'),
    400: errorResponse('CODE_INVALID, CODE_EXPIRED or CODE_LOCKED (after 3 wrong tries).'),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const startRoute = createRoute({
  method: 'post',
  path: '/auth/start',
  tags,
  summary: 'Email-first sign-in: which screen comes next for this email',
  description:
    'Call it when the customer taps Continue after typing their email. create_password: show ' +
    'sign-up; enter_password: show login; use_google: show the Google button. The other routes ' +
    'still answer EMAIL_TAKEN, USE_GOOGLE and EMAIL_NOT_VERIFIED if the account changed in between.',
  request: { body: jsonBody(EmailOnlyBody) },
  responses: {
    200: json(StartSchema, 'The next step.'),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const resendRoute = createRoute({
  method: 'post',
  path: '/auth/resend-code',
  tags,
  summary: 'Email a new verification code (the same answer for any email)',
  request: { body: jsonBody(EmailOnlyBody) },
  responses: {
    200: json(CodeSentSchema, 'A code was sent if the email has an unverified account.'),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const loginRoute = createRoute({
  method: 'post',
  path: '/auth/login',
  tags,
  summary: 'Sign in with email and password',
  request: { body: jsonBody(LoginBody) },
  responses: {
    200: json(AuthResultSchema, 'Signed in; the session is in an httpOnly cookie.'),
    401: errorResponse('INVALID_CREDENTIALS: unknown email or wrong password (same answer).'),
    403: errorResponse('EMAIL_NOT_VERIFIED (right password), or FORBIDDEN (origin).'),
    409: errorResponse('USE_GOOGLE: this account signs in with Google.'),
    422: invalid,
    429: limited,
  },
});

const googleRoute = createRoute({
  method: 'post',
  path: '/auth/google',
  tags,
  summary: 'Sign in with a Google ID token (new accounts are created)',
  request: { body: jsonBody(GoogleBody) },
  responses: {
    200: json(AuthResultSchema, 'Signed in; new accounts get Google names in prefill.'),
    401: errorResponse('INVALID_ID_TOKEN: not valid, or Google has not verified the email.'),
    403: forbidden,
    422: invalid,
  },
});

const forgotRoute = createRoute({
  method: 'post',
  path: '/auth/forgot-password',
  tags,
  summary: 'Email a password reset code (the same answer for any email)',
  request: { body: jsonBody(EmailOnlyBody) },
  responses: {
    200: json(CodeSentSchema, 'A code was sent if the email has a password account.'),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const verifyResetRoute = createRoute({
  method: 'post',
  path: '/auth/verify-reset-code',
  tags,
  summary: 'Check the emailed reset code before the new password is chosen',
  description:
    'The right code is used up and swapped for a resetToken that works once, for this email, ' +
    'for expiresInSeconds. Wrong codes share the 3 tries and the IP cap with reset-password; an ' +
    'email with no account answers CODE_INVALID. A new forgot-password cancels the token.',
  request: { body: jsonBody(VerifyResetCodeBody) },
  responses: {
    200: json(ResetTokenSchema, 'The code is right; send resetToken to reset-password.'),
    400: errorResponse('CODE_INVALID, CODE_EXPIRED or CODE_LOCKED (after 3 wrong tries).'),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const resetRoute = createRoute({
  method: 'post',
  path: '/auth/reset-password',
  tags,
  summary: 'Set a new password with a resetToken (or the emailed code); ends every session',
  request: { body: jsonBody(ResetPasswordBody) },
  responses: {
    200: json(PasswordResetSchema, 'Password changed; sign in with it.'),
    400: errorResponse(
      'RESET_TOKEN_INVALID: the token is expired, used or unknown; ask for a new code. With a ' +
        'code: CODE_INVALID, CODE_EXPIRED or CODE_LOCKED.',
    ),
    403: forbidden,
    422: invalid,
    429: limited,
  },
});

const logoutRoute = createRoute({
  method: 'post',
  path: '/auth/logout',
  tags,
  summary: 'End the session and clear the cookie',
  security: sessionAuth,
  responses: {
    204: { description: 'Signed out (also when there was no session).' },
    403: forbidden,
  },
});

const meRoute = createRoute({
  method: 'get',
  path: '/me',
  tags: ['Customer profile'],
  summary: 'The signed-in customer and what their profile still needs',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  responses: {
    200: json(CustomerSchema, 'Signed in.'),
    401: errorResponse('UNAUTHENTICATED'),
  },
});

const patchMeRoute = createRoute({
  method: 'patch',
  path: '/me',
  tags: ['Customer profile'],
  summary: 'Set first name, last name, phone and (once) a referral code',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  request: { body: jsonBody(MePatchBody) },
  responses: {
    200: json(CustomerSchema, 'The updated customer.'),
    401: errorResponse('UNAUTHENTICATED'),
    403: forbidden,
    409: errorResponse(
      'PHONE_TAKEN (verified on another account), USE_CHANGE_PHONE (the current number is ' +
        'verified: replace it through Change phone) or REFERRAL_CODE_LOCKED.',
    ),
    422: errorResponse('VALIDATION_ERROR, INVALID_PHONE or REFERRAL_CODE_INVALID.'),
  },
});

const sendPhoneCodeRoute = createRoute({
  method: 'post',
  path: '/me/phone/send-code',
  tags: ['Customer profile'],
  summary: 'Text a 6-digit code to the phone on the profile',
  description:
    'Set the phone with PATCH /me first. The code lasts 10 minutes and allows 3 tries; a new ' +
    'one can be sent after 45 seconds and replaces the last. At most 5 an hour per customer and ' +
    'per number.',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  responses: {
    200: json(CodeSentSchema, 'Code sent.'),
    401: errorResponse('UNAUTHENTICATED'),
    403: forbidden,
    409: errorResponse(
      'PHONE_REQUIRED (no phone yet), PHONE_ALREADY_VERIFIED, or PHONE_TAKEN (verified on ' +
        'another account).',
    ),
    429: limited,
    503: errorResponse('DEPENDENCY_UNAVAILABLE: the SMS could not be sent; resend later.'),
  },
});

const verifyPhoneRoute = createRoute({
  method: 'post',
  path: '/me/phone/verify',
  tags: ['Customer profile'],
  summary: 'Enter the texted code: marks the phone verified',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  request: { body: jsonBody(PhoneCodeBody) },
  responses: {
    200: json(CustomerSchema, 'The customer, with phoneVerified true.'),
    400: errorResponse(
      'CODE_INVALID, CODE_EXPIRED (also when the phone changed since) or CODE_LOCKED (after 3 ' +
        'wrong tries).',
    ),
    401: errorResponse('UNAUTHENTICATED'),
    403: forbidden,
    409: errorResponse('PHONE_TAKEN: verified on another account in the meantime.'),
    422: invalid,
  },
});

const requestFacts = (c: Context<AppEnv>): RequestFacts => ({
  // Cloudflare always sets it in front of the Worker; 'unknown' shares one strict bucket.
  ip: c.req.header('CF-Connecting-IP') ?? 'unknown',
  headers: c.req.raw.headers,
});

const setCookies = (c: Context<AppEnv>, cookies: string[]) => {
  for (const cookie of cookies) c.header('Set-Cookie', cookie, { append: true });
};

/** Nothing here may be cached by a browser or by Cloudflare. */
const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
};

/** Customer sign-in and profile routes, under /api (paths from the customer auth contract). */
export const customerRoutes = (deps: CustomerDeps) => {
  const routes = createRouter();

  routes.openAPIRegistry.registerComponent('securitySchemes', 'customerSession', {
    type: 'apiKey',
    in: 'cookie',
    name: CUSTOMER_SESSION_COOKIE,
  });

  // Scoped to these paths: the router is mounted at /api, next to other modules' routes.
  for (const path of ['/auth/*', '/me', '/me/*']) {
    routes.use(path, noStore);
    routes.use(path, csrf());
  }

  routes.openapi(signupRoute, async (c) => {
    const body = c.req.valid('json');
    const ctx = await customerContext(c);
    return c.json(await signUp(ctx, requestFacts(c), deps.email(c.env), body), 200);
  });

  routes.openapi(verifyRoute, async (c) => {
    const ctx = await customerContext(c);
    const result = await verifyEmail(ctx, requestFacts(c), c.req.valid('json'));
    setCookies(c, result.setCookies);
    return c.json({ user: await getCustomerView(ctx, result.userId) }, 200);
  });

  routes.openapi(startRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await startSignIn(ctx, requestFacts(c), c.req.valid('json')), 200);
  });

  routes.openapi(resendRoute, async (c) => {
    const ctx = await customerContext(c);
    const body = c.req.valid('json');
    return c.json(await resendCode(ctx, requestFacts(c), deps.email(c.env), body), 200);
  });

  routes.openapi(loginRoute, async (c) => {
    const ctx = await customerContext(c);
    const result = await logIn(ctx, requestFacts(c), c.req.valid('json'));
    setCookies(c, result.setCookies);
    return c.json({ user: await getCustomerView(ctx, result.userId) }, 200);
  });

  routes.openapi(googleRoute, async (c) => {
    const ctx = await customerContext(c);
    const body = c.req.valid('json');
    // Read here only, so a missing GOOGLE_CLIENT_ID breaks Google sign-in and nothing else.
    const google = { clientId: googleClientIdOf(c.env), verify: deps.google(c.env) };
    const result = await googleSignIn(ctx, requestFacts(c), google, body);
    setCookies(c, result.setCookies);
    return c.json({ user: await getCustomerView(ctx, result.userId) }, 200);
  });

  routes.openapi(forgotRoute, async (c) => {
    const ctx = await customerContext(c);
    const body = c.req.valid('json');
    return c.json(await forgotPassword(ctx, requestFacts(c), deps.email(c.env), body), 200);
  });

  routes.openapi(verifyResetRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await verifyResetCode(ctx, requestFacts(c), c.req.valid('json')), 200);
  });

  routes.openapi(resetRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await resetPassword(ctx, requestFacts(c), c.req.valid('json')), 200);
  });

  routes.openapi(logoutRoute, async (c) => {
    setCookies(c, await logOut(await customerContext(c), c.req.raw.headers));
    return c.body(null, 204);
  });

  routes.openapi(meRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await getCustomerView(ctx, c.var.customer!.id), 200);
  });

  routes.openapi(patchMeRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await updateProfile(ctx, c.var.customer!.id, c.req.valid('json')), 200);
  });

  routes.openapi(sendPhoneCodeRoute, async (c) => {
    const ctx = await customerContext(c);
    const result = await sendPhoneCode(ctx, requestFacts(c), deps.sms(c.env), c.var.customer!.id);
    return c.json(result, 200);
  });

  routes.openapi(verifyPhoneRoute, async (c) => {
    const ctx = await customerContext(c);
    return c.json(await verifyPhoneCode(ctx, c.var.customer!.id, c.req.valid('json')), 200);
  });

  return routes;
};
