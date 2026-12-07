// Which database a local command (drizzle-kit, the seed) is about to touch, and whether it is
// production. drizzle.config.ts and db/seed/run.mjs both use this file, so the production guard
// lives in one place.
import { existsSync } from 'node:fs';
import process from 'node:process';

// The production Neon endpoint ID (Neon console → production branch → Connect; the host starts
// with it, pooled or not). Not a secret. Any database whose host starts with it is treated as
// production, whatever DATABASE_BRANCH says. Change it only if the production database is replaced.
export const PRODUCTION_ENDPOINT_ID = 'ep-cold-brook-bjvorahe';

export type RawTarget = {
  url: string;
  branch: string;
  urlFromShell: boolean;
  branchFromShell: boolean;
};

export type DbTarget = {
  url: string;
  branch: string;
  host: string;
  database: string;
  source: 'shell environment' | '.dev.vars';
  isProduction: boolean;
};

/**
 * Reads DATABASE_URL and DATABASE_BRANCH, noting where each came from before .dev.vars is loaded
 * (the shell wins over the file).
 */
export const readRawTarget = (): RawTarget => {
  const urlFromShell = process.env.DATABASE_URL !== undefined;
  const branchFromShell = process.env.DATABASE_BRANCH !== undefined;
  if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');
  return {
    url: process.env.DATABASE_URL ?? '',
    branch: process.env.DATABASE_BRANCH ?? '',
    urlFromShell,
    branchFromShell,
  };
};

/** Host names and branch labels are case-insensitive in practice, so compare in lower case. */
export const isProductionDatabase = (host: string, branch: string): boolean =>
  host.toLowerCase().startsWith(PRODUCTION_ENDPOINT_ID) ||
  branch.trim().toLowerCase() === 'production';

/** Refuses a missing or mixed-source target; says whether it is production. */
export const checkDbTarget = (raw: RawTarget): DbTarget => {
  if (!raw.url || !raw.branch) {
    throw new Error(
      'Set DATABASE_URL and DATABASE_BRANCH (see README "Run locally in under 15 minutes").',
    );
  }
  if (raw.urlFromShell !== raw.branchFromShell) {
    throw new Error(
      'DATABASE_URL and DATABASE_BRANCH must come from the same place: set both in the shell, ' +
        'or neither (then both come from .dev.vars).',
    );
  }
  const { host, pathname } = new URL(raw.url);
  return {
    url: raw.url,
    branch: raw.branch,
    host,
    database: pathname.slice(1),
    source: raw.urlFromShell ? 'shell environment' : '.dev.vars',
    isProduction: isProductionDatabase(host, raw.branch),
  };
};

/** One line naming the target, without the password. */
export const describeTarget = (target: DbTarget): string =>
  `Neon branch "${target.branch}", host ${target.host}, database ${target.database} ` +
  `(from ${target.source})`;
