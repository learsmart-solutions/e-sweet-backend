import { ResendEmailSender } from './adapters/email/resend';
import { createApp } from './http/app';
import { healthRoutes } from './http/health';
import { runScheduled } from './jobs/scheduled';
import { adminMenuRoutes, menuRoutes } from './modules/catalog';
import { checkoutRoutes } from './modules/checkout';
import {
  customerRoutes,
  googleIdTokenVerifier,
  staffRoutes,
  type EmailSender,
  type GoogleIdTokenVerifier,
} from './modules/identity';
import { kitchenRoutes } from './modules/kitchen';
import { orderRoutes } from './modules/orders';
import { adminStoreRoutes, storeRoutes } from './modules/settings';
import { googleClientIdOf, resendConfigOf } from './shared/config';
import type { Clock } from './shared/time';

/** Outside services the app talks to; tests pass fakes, the Worker uses the real ones. */
export type AppDeps = {
  email?: EmailSender;
  google?: GoogleIdTokenVerifier;
  /** Tests fix the time (opening hours, sold out today); the Worker uses the system clock. */
  clock?: Clock;
};

/** Builds the Worker's app. Tests build their own copies; the Worker uses the default export. */
export const buildApp = (deps: AppDeps = {}) =>
  createApp((api) => {
    api.route('/', healthRoutes());
    api.route('/', menuRoutes());
    api.route('/', storeRoutes());
    api.route('/staff', staffRoutes());
    api.route('/admin', adminMenuRoutes());
    api.route('/admin', adminStoreRoutes());
    api.route(
      '/',
      customerRoutes({
        email: (env) => deps.email ?? new ResendEmailSender(resendConfigOf(env)),
        google: (env) => deps.google ?? googleIdTokenVerifier(googleClientIdOf(env)),
      }),
    );
    api.route('/', checkoutRoutes({ clock: deps.clock }));
    api.route('/', orderRoutes({ clock: deps.clock }));
    api.route('/', kitchenRoutes());
  });

const app = buildApp();

export default {
  fetch: app.fetch,
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
} satisfies ExportedHandler<Env>;
