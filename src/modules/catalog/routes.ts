import { createRoute, z } from '@hono/zod-openapi';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { adminOnly, staffActor } from '../identity';
import { systemClock } from '../../shared/time';
import {
  AdminCategorySchema,
  AdminMenuItemSchema,
  AdminMenuSchema,
  CategoryPatchBody,
  IdParam,
  MenuItemPatchBody,
  MenuSchema,
  NewCategoryBody,
  NewMenuItemBody,
} from './schemas';
import {
  clearSoldOut,
  createCategory,
  createMenuItem,
  getMenu,
  listMenuForAdmin,
  markSoldOut,
  setCategoryArchived,
  setMenuItemArchived,
  updateCategory,
  updateMenuItem,
} from './service';

const menuRoute = createRoute({
  method: 'get',
  path: '/menu',
  tags: ['Menu'],
  summary: 'The menu: categories with their items (public)',
  description:
    'Archived items are hidden. Sold-out and paused state is never cached: do not cache this response.',
  responses: {
    200: { description: 'The menu.', content: { 'application/json': { schema: MenuSchema } } },
    500: errorResponse('Server error.'),
  },
});

export const menuRoutes = () => {
  const routes = createRouter();
  routes.openapi(menuRoute, async (c) => {
    const menu = await getMenu(await c.var.getDb(), systemClock);
    c.header('Cache-Control', 'no-store');
    return c.json(menu, 200);
  });
  return routes;
};

// ---- Admin (under /api/admin) ----

const adminSecurity = [{ staffSession: [] }];
const adminErrors = {
  401: errorResponse('UNAUTHENTICATED: no staff session.'),
  403: errorResponse('FORBIDDEN: not an admin, or not sent from our own origin.'),
  422: errorResponse('VALIDATION_ERROR: the field that failed is in error.field.'),
};
const categoryResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ category: AdminCategorySchema }) } },
});
const itemResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ item: AdminMenuItemSchema }) } },
});
const notFound = { 404: errorResponse('NOT_FOUND: no such id.') };

const adminRouteDefs = (() => {
  const base = { tags: ['Admin: menu'], security: adminSecurity, middleware: adminOnly() };
  const action = (
    path: string,
    summary: string,
    method: 'post' | 'put' | 'delete',
    kind: 'category' | 'item',
  ) =>
    createRoute({
      ...base,
      method,
      path,
      summary,
      request: { params: IdParam },
      responses: {
        200:
          kind === 'category'
            ? categoryResponse('Done (also when it was already so).')
            : itemResponse('Done (also when it was already so).'),
        ...adminErrors,
        ...notFound,
      },
    });
  return {
    list: createRoute({
      ...base,
      method: 'get',
      path: '/menu',
      summary: 'Every category and item, archived ones included',
      responses: {
        200: {
          description: 'The full menu.',
          content: { 'application/json': { schema: AdminMenuSchema } },
        },
        401: adminErrors[401],
        403: adminErrors[403],
      },
    }),
    createCategory: createRoute({
      ...base,
      method: 'post',
      path: '/categories',
      summary: 'Create a category',
      request: { body: jsonBody(NewCategoryBody) },
      responses: {
        201: categoryResponse('Created.'),
        ...adminErrors,
        409: errorResponse('CONFLICT (field slug): that slug is taken.'),
      },
    }),
    updateCategory: createRoute({
      ...base,
      method: 'patch',
      path: '/categories/{id}',
      summary: 'Rename or reorder a category',
      request: { params: IdParam, body: jsonBody(CategoryPatchBody) },
      responses: { 200: categoryResponse('Changed.'), ...adminErrors, ...notFound },
    }),
    archiveCategory: action(
      '/categories/{id}/archive',
      'Archive a category: it and its items leave the menu',
      'post',
      'category',
    ),
    restoreCategory: action(
      '/categories/{id}/restore',
      'Restore an archived category',
      'post',
      'category',
    ),
    createItem: createRoute({
      ...base,
      method: 'post',
      path: '/menu-items',
      summary: 'Create a menu item',
      request: { body: jsonBody(NewMenuItemBody) },
      responses: {
        201: itemResponse('Created.'),
        ...adminErrors,
        404: errorResponse('NOT_FOUND (field categoryId): no such category.'),
        409: errorResponse(
          'CONFLICT: slug taken (field slug) or category archived (field categoryId).',
        ),
      },
    }),
    updateItem: createRoute({
      ...base,
      method: 'patch',
      path: '/menu-items/{id}',
      summary: 'Edit a menu item, including its price',
      request: { params: IdParam, body: jsonBody(MenuItemPatchBody) },
      responses: {
        200: itemResponse('Changed.'),
        ...adminErrors,
        ...notFound,
        409: errorResponse('CONFLICT (field categoryId): that category is archived.'),
      },
    }),
    archiveItem: action(
      '/menu-items/{id}/archive',
      'Archive a menu item: it leaves the menu',
      'post',
      'item',
    ),
    restoreItem: action(
      '/menu-items/{id}/restore',
      'Restore an archived menu item',
      'post',
      'item',
    ),
    markSoldOut: action(
      '/menu-items/{id}/sold-out',
      'Sold out for the rest of today (clears at Lagos midnight)',
      'put',
      'item',
    ),
    clearSoldOut: action('/menu-items/{id}/sold-out', 'Available again today', 'delete', 'item'),
  };
})();

/** Admin menu editing, under /api/admin. */
export const adminMenuRoutes = () => {
  const routes = createRouter();
  const r = adminRouteDefs;
  const opts = (c: { var: { requestId: string } }) => ({ requestId: c.var.requestId });

  routes.openapi(r.list, async (c) => c.json(await listMenuForAdmin(await c.var.getDb()), 200));

  routes.openapi(r.createCategory, async (c) => {
    const category = await createCategory(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ category }, 201);
  });
  routes.openapi(r.updateCategory, async (c) => {
    const category = await updateCategory(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ category }, 200);
  });
  routes.openapi(r.archiveCategory, async (c) => {
    const category = await setCategoryArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      true,
      opts(c),
    );
    return c.json({ category }, 200);
  });
  routes.openapi(r.restoreCategory, async (c) => {
    const category = await setCategoryArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      false,
      opts(c),
    );
    return c.json({ category }, 200);
  });

  routes.openapi(r.createItem, async (c) => {
    const item = await createMenuItem(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ item }, 201);
  });
  routes.openapi(r.updateItem, async (c) => {
    const item = await updateMenuItem(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ item }, 200);
  });
  routes.openapi(r.archiveItem, async (c) => {
    const item = await setMenuItemArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      true,
      opts(c),
    );
    return c.json({ item }, 200);
  });
  routes.openapi(r.restoreItem, async (c) => {
    const item = await setMenuItemArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      false,
      opts(c),
    );
    return c.json({ item }, 200);
  });
  routes.openapi(r.markSoldOut, async (c) => {
    const item = await markSoldOut(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      opts(c),
    );
    return c.json({ item }, 200);
  });
  routes.openapi(r.clearSoldOut, async (c) => {
    const item = await clearSoldOut(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      opts(c),
    );
    return c.json({ item }, 200);
  });

  return routes;
};
