import { createApp } from './http/app';
import { healthRoutes } from './http/health';
import { menuRoutes } from './modules/catalog';
import { storeRoutes } from './modules/settings';

/** Builds the Worker's app. Tests build their own copies; the Worker uses the default export. */
export const buildApp = () =>
  createApp((api) => {
    api.route('/', healthRoutes());
    api.route('/', menuRoutes());
    api.route('/', storeRoutes());
  });

export default buildApp();
