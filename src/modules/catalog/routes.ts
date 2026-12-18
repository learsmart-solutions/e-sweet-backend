import { createRoute, z } from '@hono/zod-openapi';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { adminOnly, staffActor } from '../identity';
import { systemClock } from '../../shared/time';
import {
  AdminCategorySchema,
  AdminMenuItemSchema,
  AdminMenuOptionSchema,
  AdminMenuSchema,
  AdminOptionGroupSchema,
  AdminOptionGroupsSchema,
  CategoryPatchBody,
  IdParam,
  MenuItemOptionGroupsBody,
  MenuItemOptionGroupsSchema,
  MenuItemPatchBody,
  MenuOptionPatchBody,
  NewMenuOptionBody,
  NewOptionGroupBody,
  OptionGroupPatchBody,
  MenuSchema,
  NewCategoryBody,
  NewMenuItemBody,
} from './schemas';
import {
  clearOptionSoldOut,
  clearSoldOut,
  createCategory,
  createMenuItem,
  createMenuOption,
  createOptionGroup,
  listOptionGroupsAdmin,
  markOptionSoldOut,
  setMenuItemOptionGroups,
  setMenuOptionArchived,
  setOptionGroupArchived,
  updateMenuOption,
  updateOptionGroup,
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

const groupResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ group: AdminOptionGroupSchema }) } },
});
const optionResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ option: AdminMenuOptionSchema }) } },
});

/** Plate options (Protein, Sides): the owner's groups, their options, and which dishes offer them. */
const optionRouteDefs = (() => {
  const base = { tags: ['Admin: plate options'], security: adminSecurity, middleware: adminOnly() };
  const action = (
    path: string,
    summary: string,
    method: 'post' | 'put' | 'delete',
    kind: 'group' | 'option',
  ) =>
    createRoute({
      ...base,
      method,
      path,
      summary,
      request: { params: IdParam },
      responses: {
        200:
          kind === 'group'
            ? groupResponse('Done (also when it was already so).')
            : optionResponse('Done (also when it was already so).'),
        ...adminErrors,
        ...notFound,
      },
    });
  return {
    list: createRoute({
      ...base,
      method: 'get',
      path: '/option-groups',
      summary: 'Every option group with its options and dishes, archived ones included',
      responses: {
        200: {
          description: 'The groups.',
          content: { 'application/json': { schema: AdminOptionGroupsSchema } },
        },
        401: adminErrors[401],
        403: adminErrors[403],
      },
    }),
    createGroup: createRoute({
      ...base,
      method: 'post',
      path: '/option-groups',
      summary: 'Create an option group, e.g. Protein (min 1, max 1) or Sides (min 0, no max)',
      request: { body: jsonBody(NewOptionGroupBody) },
      responses: {
        201: groupResponse('Created.'),
        ...adminErrors,
        409: errorResponse('CONFLICT (field slug or label): that slug is taken.'),
      },
    }),
    updateGroup: createRoute({
      ...base,
      method: 'patch',
      path: '/option-groups/{id}',
      summary: 'Rename a group or change its rule (from the next order, on every dish)',
      request: { params: IdParam, body: jsonBody(OptionGroupPatchBody) },
      responses: { 200: groupResponse('Changed.'), ...adminErrors, ...notFound },
    }),
    archiveGroup: action(
      '/option-groups/{id}/archive',
      'Archive a group: it leaves every dish and is no longer required',
      'post',
      'group',
    ),
    restoreGroup: action(
      '/option-groups/{id}/restore',
      'Restore an archived group',
      'post',
      'group',
    ),
    createOption: createRoute({
      ...base,
      method: 'post',
      path: '/option-groups/{id}/options',
      summary: 'Add an option to a group, e.g. Turkey for ₦500',
      request: { params: IdParam, body: jsonBody(NewMenuOptionBody) },
      responses: {
        201: optionResponse('Created.'),
        ...adminErrors,
        ...notFound,
        409: errorResponse(
          'CONFLICT: the group is archived, or the slug is taken in this group (field slug or name).',
        ),
      },
    }),
    updateOption: createRoute({
      ...base,
      method: 'patch',
      path: '/options/{id}',
      summary: 'Edit an option, including its price (placed orders keep theirs)',
      request: { params: IdParam, body: jsonBody(MenuOptionPatchBody) },
      responses: { 200: optionResponse('Changed.'), ...adminErrors, ...notFound },
    }),
    archiveOption: action(
      '/options/{id}/archive',
      'Archive an option: it leaves the menu',
      'post',
      'option',
    ),
    restoreOption: action('/options/{id}/restore', 'Restore an archived option', 'post', 'option'),
    markSoldOut: action(
      '/options/{id}/sold-out',
      'Sold out for the rest of today (clears at Lagos midnight)',
      'put',
      'option',
    ),
    clearSoldOut: action('/options/{id}/sold-out', 'Available again today', 'delete', 'option'),
    setItemGroups: createRoute({
      ...base,
      method: 'put',
      path: '/menu-items/{id}/option-groups',
      summary: "Set the groups a dish offers, in order (replaces the dish's list)",
      description:
        'Attach groups only once the site and the counter screen send optionIds: from then on, a ' +
        'required group (min 1 or more) refuses orders for this dish that pick nothing from it.',
      request: { params: IdParam, body: jsonBody(MenuItemOptionGroupsBody) },
      responses: {
        200: {
          description: 'Set (also when it was already so).',
          content: { 'application/json': { schema: MenuItemOptionGroupsSchema } },
        },
        ...adminErrors,
        404: errorResponse('NOT_FOUND: no such dish, or (field groupIds) no such group.'),
        409: errorResponse('CONFLICT (field groupIds): a group being added is archived.'),
      },
    }),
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

  const o = optionRouteDefs;
  routes.openapi(o.list, async (c) =>
    c.json(await listOptionGroupsAdmin(await c.var.getDb()), 200),
  );
  routes.openapi(o.createGroup, async (c) => {
    const group = await createOptionGroup(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ group }, 201);
  });
  routes.openapi(o.updateGroup, async (c) => {
    const group = await updateOptionGroup(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ group }, 200);
  });
  routes.openapi(o.archiveGroup, async (c) => {
    const group = await setOptionGroupArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      true,
      opts(c),
    );
    return c.json({ group }, 200);
  });
  routes.openapi(o.restoreGroup, async (c) => {
    const group = await setOptionGroupArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      false,
      opts(c),
    );
    return c.json({ group }, 200);
  });
  routes.openapi(o.createOption, async (c) => {
    const option = await createMenuOption(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ option }, 201);
  });
  routes.openapi(o.updateOption, async (c) => {
    const option = await updateMenuOption(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json({ option }, 200);
  });
  routes.openapi(o.archiveOption, async (c) => {
    const option = await setMenuOptionArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      true,
      opts(c),
    );
    return c.json({ option }, 200);
  });
  routes.openapi(o.restoreOption, async (c) => {
    const option = await setMenuOptionArchived(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      false,
      opts(c),
    );
    return c.json({ option }, 200);
  });
  routes.openapi(o.markSoldOut, async (c) => {
    const option = await markOptionSoldOut(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      opts(c),
    );
    return c.json({ option }, 200);
  });
  routes.openapi(o.clearSoldOut, async (c) => {
    const option = await clearOptionSoldOut(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      opts(c),
    );
    return c.json({ option }, 200);
  });
  routes.openapi(o.setItemGroups, async (c) => {
    const result = await setMenuItemOptionGroups(
      await c.var.getDb(),
      staffActor(c),
      c.req.valid('param').id,
      c.req.valid('json'),
      opts(c),
    );
    return c.json(result, 200);
  });

  return routes;
};
