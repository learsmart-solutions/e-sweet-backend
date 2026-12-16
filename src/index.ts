import { ResendEmailSender } from './adapters/email/resend';
import { PaystackApi } from './adapters/paystack/paystack';
import { LogSmsSender } from './adapters/sms/log';
import { TermiiSmsSender } from './adapters/sms/termii';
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
  type SmsSender,
} from './modules/identity';
import { kitchenRoutes } from './modules/kitchen';
import { orderRoutes } from './modules/orders';
import { paymentRoutes, type PaystackGateway } from './modules/payments';
import { adminStoreRoutes, storeRoutes } from './modules/settings';
import { adminReportRoutes } from './modules/reporting';
import {
  googleClientIdOf,
  paystackSecretKeyOf,
  resendConfigOf,
  sendsRealSmsOf,
  termiiConfigOf,
} from './shared/config';
import type { Clock } from './shared/time';

/** Outside services the app talks to; tests pass fakes, the Worker uses the real ones. */
export type AppDeps = {
  email?: EmailSender;
  google?: GoogleIdTokenVerifier;
  /** Texts codes; the Worker uses Termii on staging and production, and only logs elsewhere. */
  sms?: SmsSender;
  /** Tests fix the time (opening hours, sold out today); the Worker uses the system clock. */
  clock?: Clock;
  /** Paystack's API (Initialize and Verify); the Worker uses the real one with PAYSTACK_SECRET_KEY. */
  paystack?: PaystackGateway;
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
    api.route('/admin', adminReportRoutes());
    api.route(
      '/',
      customerRoutes({
        email: (env) => deps.email ?? new ResendEmailSender(resendConfigOf(env)),
        google: (env) => deps.google ?? googleIdTokenVerifier(googleClientIdOf(env)),
        sms: (env) =>
          deps.sms ??
          (sendsRealSmsOf(env) ? new TermiiSmsSender(termiiConfigOf(env)) : new LogSmsSender()),
      }),
    );
    api.route('/', checkoutRoutes({ clock: deps.clock }));
    api.route('/', orderRoutes({ clock: deps.clock }));
    api.route('/', kitchenRoutes());
    api.route(
      '/',
      paymentRoutes({
        paystack: (env) => deps.paystack ?? new PaystackApi(paystackSecretKeyOf(env)),
      }),
    );
  });

const app = buildApp();

export default {
  fetch: app.fetch,
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
} satisfies ExportedHandler<Env>;
