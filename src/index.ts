import { createApp } from './http/app';
import { healthRoutes } from './http/health';

const app = createApp((api) => {
  api.route('/', healthRoutes());
});

export default app;
