import { cleanUpCustomerCounters, cleanUpSignInCounters } from '../modules/identity';
import { cleanUpIdempotencyKeys } from '../modules/orders';
import { expireUnpaidOrders, retryWebhookEvents, type PaystackGateway } from '../modules/payments';
import { databaseUrlOf, paystackSecretKeyOf } from '../shared/config';
import { PaystackApi } from '../adapters/paystack/paystack';
import { createRequestDb, type Db } from '../shared/db';
import { errorFacts } from '../shared/errors';
import { logger } from '../shared/logger';

/** Every day at 02:30 UTC (03:30 in Lagos), when the kitchen is closed. Also in wrangler.jsonc. */
export const DAILY_CRON = '30 2 * * *';
/** Every 5 minutes: payments Paystack confirmed but we could not record, and unpaid orders. */
export const PAYMENTS_CRON = '*/5 * * * *';

/** What a job may use besides the database. Built lazily: a job that needs none reads no secret. */
export type JobDeps = { paystack: () => PaystackGateway };

type Job = { name: string; run: (db: Db, deps: JobDeps) => Promise<number> };

const JOBS: Record<string, readonly Job[]> = {
  [DAILY_CRON]: [
    { name: 'clean_up_sign_in_counters', run: cleanUpSignInCounters },
    { name: 'clean_up_customer_counters', run: cleanUpCustomerCounters },
    { name: 'clean_up_idempotency_keys', run: cleanUpIdempotencyKeys },
  ],
  [PAYMENTS_CRON]: [
    // Retry first: a stored, paid event must pay its order before the sweeper considers expiring it.
    { name: 'retry_webhook_events', run: (db, deps) => retryWebhookEvents(db, deps.paystack()) },
    { name: 'expire_unpaid_orders', run: (db, deps) => expireUnpaidOrders(db, deps.paystack()) },
  ],
};

/**
 * Runs the jobs for one cron schedule, one after another on one connection. Every job is safe to
 * run twice. A failure is logged (no personal data) and rethrown, so Cloudflare marks the run as
 * failed; the jobs after it still run.
 */
export const runScheduled = async (
  cron: string,
  env: unknown,
  deps: Partial<JobDeps> = {},
): Promise<void> => {
  const jobs = JOBS[cron];
  if (!jobs) {
    logger.warn({ event: 'job_unknown_schedule' });
    return;
  }
  const requestDb = createRequestDb(() => databaseUrlOf(env));
  const jobDeps: JobDeps = {
    paystack: deps.paystack ?? (() => new PaystackApi(paystackSecretKeyOf(env))),
  };
  let failed: unknown;
  try {
    for (const job of jobs) {
      try {
        const count = await job.run(await requestDb.get(), jobDeps);
        logger.info({ event: 'job_finished', job: job.name, count });
      } catch (error) {
        logger.error({ event: 'job_failed', job: job.name, ...errorFacts(error) });
        failed ??= error;
      }
    }
  } finally {
    await requestDb.close();
  }
  if (failed !== undefined) throw failed;
};
