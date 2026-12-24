import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DAILY_CRON, JOBS, NIGHT_CRON, NOTIFICATIONS_CRON, PAYMENTS_CRON } from './scheduled';

type Triggers = { triggers?: { crons: string[] } };

const config = ts.parseConfigFileTextToJson(
  'wrangler.jsonc',
  readFileSync('wrangler.jsonc', 'utf8'),
).config as Triggers & { env: Record<string, Triggers> };

/** The values one cron field allows; only the forms our schedules use. */
const valuesOf = (field: string, size: number): Set<number> => {
  const all = Array.from({ length: size }, (_, value) => value);
  if (field === '*') return new Set(all);
  if (field.startsWith('*/')) return new Set(all.filter((v) => v % Number(field.slice(2)) === 0));
  return new Set(
    field.split(',').flatMap((part) => {
      const [from, to = from] = part.split('-').map(Number);
      return all.filter((v) => v >= from! && v <= to!);
    }),
  );
};

/** Minutes of the UTC day a daily-repeating schedule runs at. */
const runsOf = (cron: string): number[] => {
  const [minute, hour, ...rest] = cron.split(' ');
  expect(rest).toEqual(['*', '*', '*']);
  const minutes = [...valuesOf(minute!, 60)];
  return [...valuesOf(hour!, 24)]
    .flatMap((h) => minutes.map((m) => h * 60 + m))
    .sort((a, b) => a - b);
};

/** Minutes of the UTC day at which the named job runs, on any schedule. */
const runsOfJob = (name: string) =>
  Object.entries(JOBS)
    .filter(([, jobs]) => jobs.some((job) => job.name === name))
    .flatMap(([cron]) => runsOf(cron))
    .sort((a, b) => a - b);

const longestWait = (runs: number[]) =>
  Math.max(...runs.map((at, i) => (runs[i + 1] ?? runs[0]! + 24 * 60) - at));

const lagos = (hours: number, minutes = 0) => (hours - 1) * 60 + minutes;

describe('scheduled jobs', () => {
  it('wrangler.jsonc sets every schedule, and none without jobs', () => {
    expect([...config.triggers!.crons].sort()).toEqual(Object.keys(JOBS).sort());
    for (const env of Object.values(config.env)) {
      for (const cron of env.triggers?.crons ?? []) expect(JOBS).toHaveProperty([cron]);
    }
  });

  it.each([
    [NOTIFICATIONS_CRON, 1],
    [PAYMENTS_CRON, 5],
  ])('%s runs from 09:00 to midnight in Lagos', (cron, every) => {
    const runs = runsOf(cron);
    expect(runs[0]).toBe(lagos(9));
    expect(runs.at(-1)).toBe(lagos(24) - every);
    expect(runs).toHaveLength((15 * 60) / every);
  });

  it.each(['send_notifications', 'retry_webhook_events', 'expire_unpaid_orders'])(
    '%s never waits more than an hour, day or night',
    (name) => {
      expect(longestWait(runsOfJob(name))).toBeLessThanOrEqual(60);
    },
  );

  it('sends the daily report minutes after it is queued', () => {
    const queued = runsOf(DAILY_CRON)[0]!;
    expect(runsOf(NIGHT_CRON)).toContain(queued + 5);
  });

  it('queues payment alerts before sending emails overnight', () => {
    expect(JOBS[NIGHT_CRON]!.map((job) => job.name)).toEqual([
      'retry_webhook_events',
      'expire_unpaid_orders',
      'queue_missed_owner_report',
      'send_notifications',
    ]);
  });
});
