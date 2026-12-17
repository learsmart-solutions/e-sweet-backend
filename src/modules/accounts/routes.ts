import { createRoute } from '@hono/zod-openapi';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { noStore, requireCompleteProfile, requireCustomer } from '../identity';
import {
  AddressBody,
  AddressIdParam,
  AddressListSchema,
  AddressPatchBody,
  AddressSchema,
} from './schemas';
import { addAddress, editAddress, listMyAddresses, removeAddress } from './service';

const sessionAuth = [{ customerSession: [] }];
const tags = ['Saved addresses'];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const unauthenticated = errorResponse('UNAUTHENTICATED');
const incomplete = errorResponse(
  'PROFILE_INCOMPLETE (names and phone first), or FORBIDDEN (not sent from one of our origins).',
);
const forbidden = errorResponse('FORBIDDEN: not sent from one of our origins.');
const notFound = errorResponse(
  "NOT_FOUND: no such address on this account (also another customer's).",
);

const listRoute = createRoute({
  method: 'get',
  path: '/me/addresses',
  tags,
  summary: "The customer's saved addresses, the default first",
  security: sessionAuth,
  // Signed in is enough: a customer whose profile became incomplete still sees their own.
  middleware: [requireCustomer()] as const,
  responses: {
    200: json(AddressListSchema, 'Saved addresses (possibly none).'),
    401: unauthenticated,
  },
});

const createAddressRoute = createRoute({
  method: 'post',
  path: '/me/addresses',
  tags,
  summary: 'Save a delivery address',
  description:
    'The first address is always the default, and there is always exactly one. isDefault true ' +
    'makes a later one the default instead. state may be left out (Ogun, the only state we ' +
    'deliver in). Labels are unique per customer, whatever the case. At most 10.',
  security: sessionAuth,
  // Signed in with a complete profile (handoff §2), like placing an order.
  middleware: [requireCustomer(), requireCompleteProfile()] as const,
  request: { body: jsonBody(AddressBody) },
  responses: {
    201: json(AddressSchema, 'Saved.'),
    401: unauthenticated,
    403: incomplete,
    409: errorResponse(
      'ADDRESS_LIMIT_REACHED (10 saved already) or ADDRESS_LABEL_TAKEN (field label).',
    ),
    422: errorResponse('VALIDATION_ERROR, e.g. a state other than Ogun.'),
  },
});

const patchAddressRoute = createRoute({
  method: 'patch',
  path: '/me/addresses/{id}',
  tags,
  summary: 'Change a saved address, or make it the default',
  security: sessionAuth,
  // Signed in with a complete profile (handoff §2), like placing an order.
  middleware: [requireCustomer(), requireCompleteProfile()] as const,
  request: { params: AddressIdParam, body: jsonBody(AddressPatchBody) },
  responses: {
    200: json(AddressSchema, 'The updated address.'),
    401: unauthenticated,
    403: incomplete,
    404: notFound,
    409: errorResponse('ADDRESS_LABEL_TAKEN: another of their addresses has this label.'),
    422: errorResponse(
      'VALIDATION_ERROR, e.g. isDefault false on the default (pick another default instead).',
    ),
  },
});

const deleteAddressRoute = createRoute({
  method: 'delete',
  path: '/me/addresses/{id}',
  tags,
  summary: 'Delete a saved address',
  description: 'Deleting the default makes the newest remaining address the default.',
  security: sessionAuth,
  // Signed in is enough: a customer whose profile became incomplete can still delete their own.
  middleware: [requireCustomer()] as const,
  request: { params: AddressIdParam },
  responses: {
    204: { description: 'Deleted.' },
    401: unauthenticated,
    403: forbidden,
    404: notFound,
    422: errorResponse('VALIDATION_ERROR: the id is not a UUID.'),
  },
});

/** Saved delivery addresses, under /api. Orders keep their own copy of the address they use. */
export const addressRoutes = () => {
  const routes = createRouter();
  for (const path of ['/me/addresses', '/me/addresses/*']) {
    routes.use(path, noStore());
    routes.use(path, csrf());
  }

  routes.openapi(listRoute, async (c) => {
    const addresses = await listMyAddresses(await c.var.getDb(), c.var.customer!.id);
    return c.json({ addresses }, 200);
  });

  routes.openapi(createAddressRoute, async (c) => {
    const db = await c.var.getDb();
    return c.json(await addAddress(db, c.var.customer!.id, c.req.valid('json')), 201);
  });

  routes.openapi(patchAddressRoute, async (c) => {
    const db = await c.var.getDb();
    const { id } = c.req.valid('param');
    return c.json(await editAddress(db, c.var.customer!.id, id, c.req.valid('json')), 200);
  });

  routes.openapi(deleteAddressRoute, async (c) => {
    await removeAddress(await c.var.getDb(), c.var.customer!.id, c.req.valid('param').id);
    return c.body(null, 204);
  });

  return routes;
};
