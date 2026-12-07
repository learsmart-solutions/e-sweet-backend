import { describe, expect, it } from 'vitest';
import { PRODUCTION_ENDPOINT_ID, checkDbTarget, isProductionDatabase } from './target';

const raw = (url: string, branch: string, fromShell = false) => ({
  url,
  branch,
  urlFromShell: fromShell,
  branchFromShell: fromShell,
});
const prodHost = `${PRODUCTION_ENDPOINT_ID}.c-2.us-east-2.aws.neon.tech`;

describe('isProductionDatabase', () => {
  it('matches the production endpoint, pooled or direct, in any case', () => {
    expect(isProductionDatabase(prodHost, 'dev-ola')).toBe(true);
    expect(isProductionDatabase(`${PRODUCTION_ENDPOINT_ID}-pooler.aws.neon.tech`, 'x')).toBe(true);
    expect(isProductionDatabase(prodHost.toUpperCase(), 'x')).toBe(true);
  });

  it('matches the production label in any case, with stray spaces', () => {
    expect(isProductionDatabase('localhost', 'Production')).toBe(true);
    expect(isProductionDatabase('localhost', ' production ')).toBe(true);
  });

  it('accepts other hosts and branch names', () => {
    expect(isProductionDatabase('ep-other-branch-123.aws.neon.tech', 'staging')).toBe(false);
    expect(isProductionDatabase('localhost', 'production-copy')).toBe(false);
  });
});

describe('checkDbTarget', () => {
  it('flags a production URL even when the label says otherwise', () => {
    const target = checkDbTarget(raw(`postgres://u:p@${prodHost}/neondb`, 'staging'));
    expect(target).toMatchObject({ isProduction: true, database: 'neondb', source: '.dev.vars' });
  });

  it('flags a production URL whose host is written in upper case', () => {
    const target = checkDbTarget(raw(`postgres://u:p@${prodHost.toUpperCase()}/neondb`, 'dev'));
    expect(target.isProduction).toBe(true);
  });

  it('refuses a missing URL or branch', () => {
    expect(() => checkDbTarget(raw('', 'dev'))).toThrow(/DATABASE_URL and DATABASE_BRANCH/);
    expect(() => checkDbTarget(raw('postgres://localhost/db', ''))).toThrow(/DATABASE_BRANCH/);
  });

  it('refuses a URL from the shell with a branch from .dev.vars, and the reverse', () => {
    const base = raw('postgres://localhost/db', 'dev');
    expect(() => checkDbTarget({ ...base, urlFromShell: true })).toThrow(/same place/);
    expect(() => checkDbTarget({ ...base, branchFromShell: true })).toThrow(/same place/);
  });

  it('accepts a local database and says where it came from', () => {
    expect(checkDbTarget(raw('postgres://u:p@localhost:5432/esweet', 'local', true))).toMatchObject(
      { isProduction: false, host: 'localhost:5432', source: 'shell environment' },
    );
  });
});
