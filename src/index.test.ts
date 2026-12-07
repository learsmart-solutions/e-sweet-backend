import { describe, expect, it } from 'vitest';
import { buildApp } from './index';

const app = buildApp();

describe('GET /api/health', () => {
  it('reports ok', async () => {
    const res = await app.request('/api/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('is not served outside /api', async () => {
    const res = await app.request('/health');

    expect(res.status).toBe(404);
  });
});
