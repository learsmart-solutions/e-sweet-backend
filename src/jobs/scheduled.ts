import { cleanUpCustomerCounters, cleanUpSignInCounters } from '../modules/identity';
import { cleanUpIdempotencyKeys } from '../modules/orders';
import { databaseUrlOf } from '../shared/config';
import { createRequestDb, type Db } from '../shared/db';
import { errorFacts } from '../shared/errors';
import { logger } from '../shared/logger';

/** Every day at 02:30 UTC (03:30 in Lagos), when the kitchen is closed. Also in wrangler.jsonc. */
export const DAILY_CRON = '30 2 * * *';

type Job = { name: string; run: (db: Db) => Promise<number> };

const JOBS: Record<string, readonly Job[]> = {
  [DAILY_CRON]: [
    { name: 'clean_up_sign_in_counters', run: cleanUpSignInCounters },
    { name: 'clean_up_customer_counters', run: cleanUpCustomerCounters },
    { name: 'clean_up_idempotency_keys', run: cleanUpIdempotencyKeys },
  ],
};

/**
 * Runs the jobs for one cron schedule, one after another on one connection. Every job is safe to
 * run twice. A failure is logged (no personal data) and rethrown, so Cloudflare marks the run as
 * failed; the jobs after it still run.
 */
export const runScheduled = async (cron: string, env: unknown): Promise<void> => {
  const jobs = JOBS[cron];
  if (!jobs) {
    logger.warn({ event: 'job_unknown_schedule' });
    return;
  }
  const requestDb = createRequestDb(() => databaseUrlOf(env));
  let failed: unknown;
  try {
    for (const job of jobs) {
      try {
        const count = await job.run(await requestDb.get());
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
