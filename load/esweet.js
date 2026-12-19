// k6 load test for the e'sweet API. Pick a profile with -e PROFILE=smoke|average|stress|spike|soak
// (load/README.md). Three kinds of traffic run side by side:
//   browse  - anyone opening the site: the menu and the store status, sometimes a quote;
//   order   - a signed-in customer placing a pickup order (left unpaid; the sweeper expires it),
//             then opening it and their order history; now and then a retried tap (same key);
//   kitchen - staff screens polling the kitchen board every 3 s, as the staff app does.
// Payment, sign-up and anything that sends email are left out: they call Paystack or Resend.
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';
import {
  ADMIN_EMAIL,
  bag,
  customerEmail,
  expectStatus,
  get,
  orderableItems,
  pick,
  post,
  signIn,
  uuid,
} from './lib.js';

const PROFILE = __ENV.PROFILE || 'smoke';
// Sign-in allows 20 attempts per IP in 15 minutes (by design), so setup signs in a few customers
// and every buyer reuses their sessions. Two runs of the default fit in one window.
const SESSIONS = Number(__ENV.LOAD_SESSIONS || '8');

const rateLimited = new Counter('rate_limited');

/** Arrival-rate traffic: each stage's target is iterations (visits or orders) per minute. */
const arrivals = (exec, stages, maxVUs) => ({
  executor: 'ramping-arrival-rate',
  exec,
  startRate: stages[0].target,
  timeUnit: '1m',
  preAllocatedVUs: Math.ceil(maxVUs / 4),
  maxVUs,
  stages,
});
const screens = (vus, duration) => ({ executor: 'constant-vus', exec: 'kitchen', vus, duration });
const stage = (duration, target) => ({ duration, target });

// Per minute. A lunch rush for one kitchen: ~300 site visits and ~12 orders, three staff screens.
const PROFILES = {
  smoke: {
    browse: arrivals('browse', [stage('30s', 60)], 5),
    order: arrivals('order', [stage('30s', 12)], 3),
    kitchen: screens(1, '30s'),
  },
  average: {
    browse: arrivals('browse', [stage('2m', 300), stage('5m', 300), stage('1m', 0)], 50),
    order: arrivals('order', [stage('2m', 12), stage('5m', 12), stage('1m', 0)], 10),
    kitchen: screens(3, '8m'),
  },
  // Keeps climbing until something gives: where do errors or slow answers start?
  stress: {
    browse: arrivals(
      'browse',
      [stage('2m', 600), stage('3m', 1500), stage('3m', 3000), stage('3m', 6000), stage('2m', 0)],
      400,
    ),
    order: arrivals(
      'order',
      [stage('2m', 30), stage('3m', 60), stage('3m', 120), stage('3m', 300), stage('2m', 0)],
      100,
    ),
    kitchen: screens(5, '13m'),
  },
  // A sudden rush (a promotion going out): from quiet to 30× in ten seconds, then quiet again.
  spike: {
    browse: arrivals(
      'browse',
      [
        stage('1m', 120),
        stage('10s', 3600),
        stage('1m', 3600),
        stage('10s', 120),
        stage('1m', 120),
      ],
      300,
    ),
    order: arrivals(
      'order',
      [stage('1m', 6), stage('10s', 180), stage('1m', 180), stage('10s', 6), stage('1m', 6)],
      60,
    ),
    kitchen: screens(3, '3m30s'),
  },
  // The average load for half an hour: slow leaks, connection or memory build-up.
  soak: {
    browse: arrivals('browse', [stage('2m', 300), stage('26m', 300), stage('2m', 0)], 50),
    order: arrivals('order', [stage('2m', 12), stage('26m', 12), stage('2m', 0)], 10),
    kitchen: screens(3, '30m'),
  },
};
if (!PROFILES[PROFILE]) throw new Error(`PROFILE must be one of ${Object.keys(PROFILES)}`);

const failRate = PROFILE === 'stress' ? 'rate<0.10' : 'rate<0.01';
export const options = {
  scenarios: PROFILES[PROFILE],
  thresholds: {
    // Under 1% errors (stress: stop once more than 10% fail, after a minute of it).
    http_req_failed:
      PROFILE === 'stress'
        ? [{ threshold: failRate, abortOnFail: true, delayAbortEval: '1m' }]
        : [failRate],
    checks: ['rate>0.99'],
    'http_req_duration{flow:browse}': ['p(95)<500'],
    'http_req_duration{flow:quote}': ['p(95)<800'],
    'http_req_duration{flow:order}': ['p(95)<1500'],
    'http_req_duration{flow:kitchen}': ['p(95)<500'],
    rate_limited: ['count==0'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// Grafana Cloud k6 only: LOAD_ZONES="amazon:de:frankfurt,amazon:gb:london" shares the traffic
// equally between those load zones (each with its own IP addresses).
const zones = (__ENV.LOAD_ZONES || '').split(',').filter(Boolean);
if (zones.length > 0) {
  const share = Math.floor(100 / zones.length);
  options.cloud = {
    name: `e'sweet ${PROFILE}`,
    distribution: Object.fromEntries(
      zones.map((loadZone, i) => [
        `zone${i + 1}`,
        { loadZone, percent: i === 0 ? 100 - share * (zones.length - 1) : share },
      ]),
    ),
  };
}

export function setup() {
  const customers = [];
  for (let i = 1; i <= SESSIONS; i += 1) customers.push(signIn('/auth/login', customerEmail(i)));
  return {
    customers,
    staff: signIn('/staff/auth/sign-in', ADMIN_EMAIL),
    items: orderableItems(),
  };
}

const counted = (res) => {
  if (res.status === 429) rateLimited.add(1);
  return res;
};

export function browse(data) {
  const tags = { flow: 'browse' };
  expectStatus(counted(get('/menu', undefined, tags)), 'menu', 200);
  expectStatus(counted(get('/store', undefined, tags)), 'store', 200);
  sleep(1 + Math.random() * 2);
  if (Math.random() < 0.3) {
    const res = post(
      '/checkout/quote',
      { fulfilmentType: 'pickup', items: bag(data.items) },
      undefined,
      { flow: 'quote' },
    );
    expectStatus(counted(res), 'quote', 200);
  }
}

export function order(data) {
  const cookie = pick(data.customers);
  const tags = { flow: 'order' };
  const body = { fulfilmentType: 'pickup', items: bag(data.items) };
  const key = uuid();
  const placed = counted(post('/orders', body, cookie, tags, { 'Idempotency-Key': key }));
  if (!expectStatus(placed, 'place order', 201)) return;
  const code = placed.json('code');

  // A double tap or a retry after a timeout: the same key and body give back the same order.
  if (Math.random() < 0.1) {
    const again = counted(post('/orders', body, cookie, tags, { 'Idempotency-Key': key }));
    expectStatus(again, 'retried order', 200);
  }
  sleep(1);
  expectStatus(counted(get(`/orders/${code}`, cookie, tags)), 'open order', 200);
  expectStatus(counted(get('/me/orders', cookie, tags)), 'order history', 200);
}

// Each staff screen keeps the last version it saw, as the app does (one virtual user = one screen).
let boardVersion;

export function kitchen(data) {
  const path =
    boardVersion === undefined ? '/kitchen/orders' : `/kitchen/orders?since=${boardVersion}`;
  const res = counted(get(path, data.staff, { flow: 'kitchen' }));
  expectStatus(res, 'kitchen board', 200, 304);
  if (res.status === 200) boardVersion = res.json('version');
  sleep(3);
}
