import { Hono } from 'hono';

// Everything is served under /api so the API can share the website's domain.
const app = new Hono().basePath('/api');

app.get('/health', (c) => c.json({ status: 'ok' }));

export default app;
