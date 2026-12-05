import { existsSync } from 'node:fs';

/**
 * Which database a local command (drizzle-kit, admin:create) is about to touch, and the guard that
 * refuses production unless asked for by name. Shared so both commands apply the same rules.
 */

// The production Neon endpoint ID, e.g. "ep-cool-river-123456" (Neon console → production branch →
// Connect; the host starts with it). Not a secret. Any database whose host starts with it is
// treated as production, whatever DATABASE_BRANCH says.
export const PRODUCTION_ENDPOINT_ID = 'ep-cold-brook-bjvorahe';

export type TargetInput = {
  url: string;
  branch: string;
  urlFromShell: boolean;
  branchFromShell: boolean;
  /** CONFIRM_PRODUCTION_DB; must be exactly "production" to touch production. */
  confirm: string | undefined;
  productionEndpointId?: string;
};

export type Target = { host: string; database: string; branch: string; source: string };

/** Checks the target and returns what to print; throws with a plain reason when it refuses. */
export const checkDatabaseTarget = (input: TargetInput): Target => {
  const endpoint = (input.productionEndpointId ?? PRODUCTION_ENDPOINT_ID).toLowerCase();
  if (!input.url || !input.branch) {
    throw new Error(
      'Set DATABASE_URL and DATABASE_BRANCH (see README "Run locally in under 15 minutes").',
    );
  }
  if (input.urlFromShell !== input.branchFromShell) {
    throw new Error(
      'DATABASE_URL and DATABASE_BRANCH must come from the same place: set both in the shell, ' +
        'or neither (then both come from .dev.vars).',
    );
  }
  if (endpoint.startsWith('<')) {
    throw new Error(
      'Fill in PRODUCTION_ENDPOINT_ID in scripts/db-target.ts (see the comment there).',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }
  // Host names and branch labels are case-insensitive in practice, so compare in lower case.
  const host = parsed.host.toLowerCase();
  const isProduction =
    host.startsWith(endpoint) || input.branch.trim().toLowerCase() === 'production';
  if (isProduction && input.confirm !== 'production') {
    throw new Error(
      `Refusing: ${host} is the production database (or DATABASE_BRANCH says production). ` +
        'Set CONFIRM_PRODUCTION_DB=production for this one command if you really mean it.',
    );
  }
  return {
    host,
    database: decodeURIComponent(parsed.pathname.slice(1)),
    branch: input.branch,
    source: input.urlFromShell ? 'shell environment' : '.dev.vars',
  };
};

/** Reads the target from the shell, then .dev.vars for what the shell didn't set (the shell wins). */
export const readDatabaseTarget = (): TargetInput => {
  const urlFromShell = process.env.DATABASE_URL !== undefined;
  const branchFromShell = process.env.DATABASE_BRANCH !== undefined;
  if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');
  return {
    url: process.env.DATABASE_URL ?? '',
    branch: process.env.DATABASE_BRANCH ?? '',
    urlFromShell,
    branchFromShell,
    confirm: process.env.CONFIRM_PRODUCTION_DB,
  };
};

/** The one line both commands print before touching anything (no password: host and names only). */
export const describeTarget = (tool: string, target: Target): string =>
  `${tool} target: Neon branch "${target.branch}", host ${target.host}, database ` +
  `${target.database} (from ${target.source})`;
