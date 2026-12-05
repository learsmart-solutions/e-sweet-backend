import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Staff } from '../modules/identity';
import type { Db } from '../shared/db';
import { AppError, ERROR_CODES, defaultMessage } from '../shared/errors';
import { appEnvOf, type AppEnvName } from '../shared/config';

/** What every handler can read from the context. */
export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
    /** The request's database handle; connects on first call. Await database calls one at a time. */
    getDb: () => Promise<Db>;
    /** The signed-in staff member; set by requireStaff, never by the client. */
    staff?: Staff;
  };
};

// Zod's built-in messages are developer English ("Invalid input: expected string, received
// number") and can echo what the client sent (`Unrecognized key: "..."`). Anything a schema
// doesn't word itself gets the fixed validation message instead. Messages a schema sets
// (`z.string().min(8, 'Password must ...')`) are untouched. This is global to Zod on purpose:
// it is the one place that guarantees it.
z.config({ customError: () => defaultMessage('VALIDATION_ERROR') });

// A client can choose some keys that end up in a path (e.g. a record). Only plain paths are
// reported as `field`; anything else becomes null.
const SAFE_FIELD = /^[A-Za-z0-9_.]{1,60}$/;

/**
 * Turns a failed Zod check into VALIDATION_ERROR, blaming the first field that failed.
 * The message is the schema's own message, or the fixed default; the input is never echoed or
 * logged.
 */
export const validationHook = (
  result: { success: true } | { success: false; error: z.ZodError },
): void => {
  if (result.success) return;
  const issue = result.error.issues[0];
  const path = issue ? issue.path.join('.') : '';
  const field = SAFE_FIELD.test(path) ? path : null;
  throw new AppError('VALIDATION_ERROR', issue ? { field, message: issue.message } : { field });
};

/**
 * A JSON request body that is always validated. Use this instead of writing `body` by hand: in
 * zod-openapi a body without `required: true` and without a Content-Type skips validation and
 * hands the handler `{}` typed as valid.
 */
export const jsonBody = <T extends z.ZodType>(schema: T) => ({
  required: true as const,
  content: { 'application/json': { schema } },
});

/** Every router is made here, so validation failures always use the error shape. */
export const createRouter = () => new OpenAPIHono<AppEnv>({ defaultHook: validationHook });

export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string().openapi({ description: 'Safe to show to the user.' }),
      field: z.string().nullable().openapi({ description: 'The request field to blame, or null.' }),
      requestId: z
        .string()
        .openapi({ description: 'Also sent as X-Request-Id. Quote it in support.' }),
    }),
  })
  .openapi('Error');

export const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorSchema } },
});

// ---- API docs ---------------------------------------------------------------------------------

/** Where /api/openapi.json and /api/docs are served. Anywhere else (production) they are 404. */
const DOCS_ENVIRONMENTS: ReadonlySet<AppEnvName> = new Set(['local', 'preview', 'staging']);

const DOCUMENT_CONFIG = {
  openapi: '3.1.0',
  info: {
    title: "e'sweet API",
    version: '0.1.0',
    description: 'Errors use { error: { code, message, field, requestId } }.',
  },
};

type DocumentSource = { getOpenAPI31Document: OpenAPIHono['getOpenAPI31Document'] };

/** The OpenAPI document for the whole app; also used by `npm run openapi`. */
export const openApiDocument = (app: DocumentSource) => app.getOpenAPI31Document(DOCUMENT_CONFIG);

// Loaded by the browser, not the Worker. Exact version plus Subresource Integrity, so a changed
// or tampered file is refused. The hashes are sha384 of swagger-ui-dist 5.36.0's files (the
// jsDelivr copies match the npm tarball). Changing the version means recomputing both:
//   curl -s <url> | openssl dgst -sha384 -binary | openssl base64 -A
export const SWAGGER_UI_ASSETS = {
  css: {
    url: 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui.css',
    integrity: 'sha384-z/AtSaOHGn5MJ5auAHXUypohywlIWLBZo1jeGmhdpVIbCnFhxAH92cwdV41oyINc',
  },
  js: {
    url: 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui-bundle.js',
    integrity: 'sha384-fUpRgC19yPykTqzdrUbdAg8NTiu16NEKf9U12J+IJWCg8/1mEI8f2+PEIz60Wyd+',
  },
} as const;

const { css, js } = SWAGGER_UI_ASSETS;

const docsPage = (specUrl: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>e'sweet API</title>
<link rel="stylesheet" href="${css.url}" integrity="${css.integrity}" crossorigin="anonymous">
</head>
<body>
<div id="swagger-ui"></div>
<script src="${js.url}" integrity="${js.integrity}" crossorigin="anonymous"></script>
<script>window.ui = SwaggerUIBundle({ url: ${JSON.stringify(specUrl)}, dom_id: '#swagger-ui' });</script>
</body>
</html>`;

const openApiJsonRoute = createRoute({
  method: 'get',
  path: '/openapi.json',
  tags: ['Docs'],
  summary: 'This OpenAPI document (local, preview and staging only)',
  responses: {
    200: {
      description: 'The OpenAPI 3.1 document.',
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
    },
    404: errorResponse('Not served in this environment.'),
    500: errorResponse('Server error, including missing configuration.'),
  },
});

const docsRoute = createRoute({
  method: 'get',
  path: '/docs',
  tags: ['Docs'],
  summary: 'Swagger UI for this API (local, preview and staging only)',
  responses: {
    200: { description: 'HTML page.', content: { 'text/html': { schema: z.string() } } },
    404: errorResponse('Not served in this environment.'),
    500: errorResponse('Server error, including missing configuration.'),
  },
});

/**
 * Serves the docs where the environment allows it. A missing or unknown APP_ENV throws a
 * ConfigError (500), and production answers 404: both fail closed.
 */
export const docsRoutes = (source: () => DocumentSource) => {
  const routes = createRouter();

  routes.use('/openapi.json', async (c, next) => {
    if (!DOCS_ENVIRONMENTS.has(appEnvOf(c.env))) throw new AppError('NOT_FOUND');
    await next();
  });
  routes.use('/docs', async (c, next) => {
    if (!DOCS_ENVIRONMENTS.has(appEnvOf(c.env))) throw new AppError('NOT_FOUND');
    await next();
  });

  routes.openapi(openApiJsonRoute, (c) => c.json(openApiDocument(source()), 200));
  routes.openapi(docsRoute, (c) => c.html(docsPage('/api/openapi.json'), 200));

  return routes;
};
