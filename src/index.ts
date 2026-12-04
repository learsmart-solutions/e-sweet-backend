import { Hono } from 'hono';
import { healthRoutes } from './http/health';

// Everything is served under /api so the API can share the website's domain.
const app = new Hono<{ Bindings: Env }>().basePath('/api');

app.route('/', healthRoutes());

export default app;
