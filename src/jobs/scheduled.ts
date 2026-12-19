import {
  cleanUpCustomerCounters,
  cleanUpExpiredCodes,
  cleanUpSignInCounters,
  customerEmailOf,
} from '../modules/identity';
import {
  cleanUpOutbox,
  sendDueNotifications,
  type NotificationSender,
} from '../modules/notifications';
import { cleanUpIdempotencyKeys } from '../modules/orders';
import { queueMissedOwnerReport, queueOwnerDailyReport } from '../modules/reporting';
import {
  expireUnpaidOrders,
  retryWebhookEvents,
  succeededPaymentOf,
  type PaystackGateway,
} from '../modules/payments';
import {
  alertConfigOf,
  databaseUrlOf,
  ownerReportEmailsOf,
  paystackSecretKeyOf,
  resendConfigOf,
} from '../shared/config';
import { ResendEmailSender } from '../adapters/email/resend';
import { PaystackApi } from '../adapters/paystack/paystack';
import { createRequestDb, type Db } from '../shared/db';
import { errorFacts } from '../shared/errors';
import { logger } from '../shared/logger';
import { systemClock } from '../shared/time';

/** Every day at 02:30 UTC (03:30 in Lagos), when the kitchen is closed. Also in wrangler.jsonc. */
export const DAILY_CRON = '30 2 * * *';
/** Every 5 minutes: payments Paystack confirmed but we could not record, and unpaid orders. */
export const PAYMENTS_CRON = '*/5 * * * *';

/** Every minute: emails waiting in the outbox. */
export const NOTIFICATIONS_CRON = '* * * * *';

/** What a job may use besides the database. Built lazily: a job that needs none reads no secret. */
export type JobDeps = {
  paystack: () => PaystackGateway;
  /**
   * The sender, where payment alerts go (ALERT_EMAIL), the owners' addresses for the daily report
   * (OWNER_REPORT_EMAIL), and the subject tag for messages to the business outside production.
   */
  email: () => {
    sender: NotificationSender;
    alertEmail: string;
    ownerReportEmails: readonly string[];
    subjectTag: string;
  };
};

/**
 * The owners' addresses, or none if OWNER_REPORT_EMAIL is missing or wrong: then the daily report
 * is skipped (and this logs an error), but customer emails and payment alerts still go.
 */
const ownerEmailsOrNone = (env: unknown): readonly string[] => {
  try {
    return ownerReportEmailsOf(env);
  } catch (error) {
    logger.error({ event: 'config_invalid', ...errorFacts(error) });
    return [];
  }
};

type Job = { name: string; run: (db: Db, deps: JobDeps) => Promise<number> };

const JOBS: Record<string, readonly Job[]> = {
  [DAILY_CRON]: [
    { name: 'clean_up_sign_in_counters', run: cleanUpSignInCounters },
    { name: 'clean_up_customer_counters', run: cleanUpCustomerCounters },
    { name: 'clean_up_expired_codes', run: cleanUpExpiredCodes },
    { name: 'clean_up_idempotency_keys', run: cleanUpIdempotencyKeys },
    { name: 'clean_up_outbox', run: cleanUpOutbox },
    { name: 'queue_owner_daily_report', run: (db) => queueOwnerDailyReport(db, systemClock) },
  ],
  [PAYMENTS_CRON]: [
    // Retry first: a stored, paid event must pay its order before the sweeper considers expiring it.
    { name: 'retry_webhook_events', run: (db, deps) => retryWebhookEvents(db, deps.paystack()) },
    { name: 'expire_unpaid_orders', run: (db, deps) => expireUnpaidOrders(db, deps.paystack()) },
    // Backup for the daily run above, which Cloudflare doesn't retry if it fails.
    {
      name: 'queue_missed_owner_report',
      run: (db) => queueMissedOwnerReport(db, systemClock),
    },
  ],
  [NOTIFICATIONS_CRON]: [
    {
      name: 'send_notifications',
      run: (db, deps) => {
        const { sender, alertEmail, ownerReportEmails, subjectTag } = deps.email();
        return sendDueNotifications(db, sender, {
          customerEmail: customerEmailOf,
          alertEmail,
          ownerReportEmails,
          paymentOf: succeededPaymentOf,
          subjectTag,
        });
      },
    },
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
    email:
      deps.email ??
      (() => {
        const config = resendConfigOf(env);
        return {
          sender: new ResendEmailSender(config),
          ...alertConfigOf(env),
          ownerReportEmails: ownerEmailsOrNone(env),
        };
      }),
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
