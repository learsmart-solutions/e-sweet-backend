import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../index';
import { SWAGGER_UI_ASSETS, openApiDocument } from './openapi';

const app = buildApp();

const envFor = (appEnv?: string) => (appEnv === undefined ? {} : { APP_ENV: appEnv });

let spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  spies = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

describe('API docs', () => {
  it.each(['local', 'preview', 'staging'])('serves /api/openapi.json in %s', async (appEnv) => {
    const res = await app.request('/api/openapi.json', {}, envFor(appEnv));
    const document = (await res.json()) as { openapi: string; paths: Record<string, unknown> };

    expect(res.status).toBe(200);
    expect(document.openapi).toBe('3.1.0');
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(['/api/health', '/api/health/db', '/api/openapi.json', '/api/docs']),
    );
  });

  it.each(['local', 'preview', 'staging'])(
    'serves Swagger UI at /api/docs in %s',
    async (appEnv) => {
      const res = await app.request('/api/docs', {}, envFor(appEnv));
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/html/);
      expect(html).toContain('"/api/openapi.json"');
    },
  );

  it('loads every CDN asset at an exact version, with an integrity hash and crossorigin', async () => {
    const html = await (await app.request('/api/docs', {}, envFor('local'))).text();
    const externalTags = html.match(/<(?:script|link)\b[^>]*\bhttps?:\/\/[^>]*>/g) ?? [];

    expect(externalTags).toHaveLength(2);
    for (const tag of externalTags) {
      const url = /(?:src|href)="([^"]+)"/.exec(tag)?.[1] ?? '';
      expect(url).toMatch(/^https:\/\/cdn\.jsdelivr\.net\/npm\/swagger-ui-dist@\d+\.\d+\.\d+\//);
      expect(tag).toMatch(/\bintegrity="sha384-[A-Za-z0-9+/]{64}"/);
      expect(tag).toMatch(/\bcrossorigin="anonymous"/);
    }
    expect(html).toContain(
      `src="${SWAGGER_UI_ASSETS.js.url}" integrity="${SWAGGER_UI_ASSETS.js.integrity}"`,
    );
    expect(html).toContain(
      `href="${SWAGGER_UI_ASSETS.css.url}" integrity="${SWAGGER_UI_ASSETS.css.integrity}"`,
    );
  });

  it.each(['/api/openapi.json', '/api/docs'])('answers 404 for %s in production', async (path) => {
    const res = await app.request(path, {}, envFor('production'));
    const text = await res.text();

    expect(res.status).toBe(404);
    expect(JSON.parse(text).error.code).toBe('NOT_FOUND');
    expect(text).not.toMatch(/openapi"|swagger/i);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['unknown (wrong case)', 'Staging'],
    ['unknown (abbreviation)', 'prod'],
    ['unknown (other name)', 'dev'],
  ])('fails closed when APP_ENV is %s (500, no document)', async (_label, appEnv) => {
    for (const path of ['/api/openapi.json', '/api/docs']) {
      const res = await app.request(path, {}, envFor(appEnv));
      const text = await res.text();

      expect(res.status).toBe(500);
      expect(JSON.parse(text).error.code).toBe('INTERNAL_ERROR');
      expect(text).not.toMatch(/openapi"|swagger/i);
    }
  });

  it('fails closed when the Worker has no env at all', async () => {
    for (const path of ['/api/openapi.json', '/api/docs']) {
      const res = await app.request(path);

      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
    }
  });

  it('documents the error shape on every route that can fail', () => {
    const document = openApiDocument(app);
    const errorSchema = document.components?.schemas?.Error;

    expect(errorSchema).toBeDefined();
    const healthDb = document.paths?.['/api/health/db']?.get?.responses;
    expect(Object.keys(healthDb ?? {})).toEqual(
      expect.arrayContaining(['200', '404', '500', '503']),
    );
  });
});
