import { createApp } from './http/app';
import { healthRoutes } from './http/health';
import { staffRoutes } from './modules/identity';

/** Builds the Worker's app. Tests build their own copies; the Worker uses the default export. */
export const buildApp = () =>
  createApp((api) => {
    api.route('/', healthRoutes());
    api.route('/staff', staffRoutes());
  });

export default buildApp();
