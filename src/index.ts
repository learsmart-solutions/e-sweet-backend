import { createApp } from './http/app';
import { healthRoutes } from './http/health';
import { runScheduled } from './jobs/scheduled';
import { adminMenuRoutes, menuRoutes } from './modules/catalog';
import { staffRoutes } from './modules/identity';
import { adminStoreRoutes, storeRoutes } from './modules/settings';

/** Builds the Worker's app. Tests build their own copies; the Worker uses the default export. */
export const buildApp = () =>
  createApp((api) => {
    api.route('/', healthRoutes());
    api.route('/', menuRoutes());
    api.route('/', storeRoutes());
    api.route('/staff', staffRoutes());
    api.route('/admin', adminMenuRoutes());
    api.route('/admin', adminStoreRoutes());
  });

const app = buildApp();

export default {
  fetch: app.fetch,
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
} satisfies ExportedHandler<Env>;
