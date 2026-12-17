// Shared pieces of the k6 load tests (load/README.md). k6 runs this JavaScript itself (not Node).
import http from 'k6/http';
import { check, fail } from 'k6';

/**
 * Where the test may run: a local `npm run dev`, or the temporary load-test Worker. Never the
 * live site, staging or production: those hold real customers, orders and payments.
 */
const ALLOWED_TARGET =
  /^(http:\/\/(localhost|127\.0\.0\.1)(:\d+)?|https:\/\/e-sweet-api-loadtest\.[a-z0-9-]+\.workers\.dev)$/;

export const BASE_URL = (__ENV.BASE_URL || '').replace(/\/+$/, '');
if (!ALLOWED_TARGET.test(BASE_URL)) {
  throw new Error(
    `BASE_URL must be http://localhost:<port> or https://e-sweet-api-loadtest.<subdomain>.workers.dev, got "${BASE_URL}"`,
  );
}
export const PASSWORD = __ENV.LOAD_TEST_PASSWORD || '';
if (!PASSWORD) throw new Error('Set LOAD_TEST_PASSWORD (the one load:seed used).');

export const EMAIL_DOMAIN = 'load.esweet.test';
export const customerEmail = (i) => `customer${String(i).padStart(4, '0')}@${EMAIL_DOMAIN}`;
export const ADMIN_EMAIL = `admin@${EMAIL_DOMAIN}`;

const api = (path) => `${BASE_URL}/api${path}`;

/** JSON headers; Origin is the API's own, as a browser on our site sends (the CSRF check). */
const headers = (cookie, extra = {}) => ({
  'Content-Type': 'application/json',
  Origin: BASE_URL,
  ...(cookie ? { Cookie: cookie } : {}),
  ...extra,
});

/** Requests go out without k6's cookie jar: each virtual user sends the session it was given. */
const noJar = { jar: null };

export const get = (path, cookie, tags) =>
  http.get(api(path), { headers: headers(cookie), tags, ...noJar });

export const post = (path, body, cookie, tags, extra) =>
  http.post(api(path), JSON.stringify(body), {
    headers: headers(cookie, extra),
    tags,
    ...noJar,
  });

/** "name=value; …" from a response's Set-Cookie headers. */
const cookieOf = (res) =>
  Object.entries(res.cookies)
    .map(([name, values]) => `${name}=${values[0].value}`)
    .join('; ');

/** Signs in and returns the session cookie. Fails the setup if it can't. */
export const signIn = (path, email) => {
  const res = post(path, { email, password: PASSWORD }, undefined, { flow: 'sign_in' });
  if (res.status !== 200) {
    fail(
      `sign-in for ${email} answered ${res.status}: run load:seed first, with the same password`,
    );
  }
  return cookieOf(res);
};

/** Dishes a test can order with no picks: on sale today and with no required option group. */
export const orderableItems = () => {
  const res = get('/menu', undefined, { flow: 'setup' });
  if (res.status !== 200) fail(`GET /menu answered ${res.status}`);
  const items = res
    .json('categories')
    .flatMap((category) => category.items)
    .filter((item) => !item.soldOutToday && item.optionGroups.every((group) => group.min === 0))
    .map((item) => item.id);
  if (items.length === 0) fail('the menu has nothing to order: run load:seed first');
  return items;
};

export const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** A small bag: one to three different dishes, one or two of each. */
export const bag = (items) => {
  const chosen = new Set();
  const size = 1 + Math.floor(Math.random() * Math.min(3, items.length));
  while (chosen.size < size) chosen.add(pick(items));
  return [...chosen].map((menuItemId) => ({
    menuItemId,
    quantity: 1 + Math.floor(Math.random() * 2),
  }));
};

export const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });

export const expectStatus = (res, name, ...statuses) =>
  check(res, { [`${name}: ${statuses.join(' or ')}`]: (r) => statuses.includes(r.status) });
