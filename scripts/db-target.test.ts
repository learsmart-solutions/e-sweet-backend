import { describe, expect, it } from 'vitest';
import { PRODUCTION_ENDPOINT_ID, checkDatabaseTarget, type TargetInput } from './db-target';

// Placeholder credentials only; none of these hosts is contacted.
const PROD_HOST = `${PRODUCTION_ENDPOINT_ID}-pooler.c-2.eu-central-1.aws.neon.tech`;
const STAGING_HOST = 'ep-staging-branch-123456.c-2.eu-central-1.aws.neon.tech';
const url = (host: string) => `postgresql://user:pw@${host}/neondb?sslmode=require`;

const input = (overrides: Partial<TargetInput> = {}): TargetInput => ({
  url: url(STAGING_HOST),
  branch: 'staging',
  urlFromShell: false,
  branchFromShell: false,
  confirm: undefined,
  ...overrides,
});

describe('checkDatabaseTarget', () => {
  it('allows a non-production branch and reports where the values came from', () => {
    expect(checkDatabaseTarget(input())).toEqual({
      host: STAGING_HOST,
      database: 'neondb',
      branch: 'staging',
      source: '.dev.vars',
    });
    expect(checkDatabaseTarget(input({ urlFromShell: true, branchFromShell: true })).source).toBe(
      'shell environment',
    );
  });

  it.each([
    [
      'the production host, direct',
      url(PRODUCTION_ENDPOINT_ID + '.c-2.eu-central-1.aws.neon.tech'),
    ],
    ['the production host, pooled', url(PROD_HOST)],
    ['the production host in upper case', url(PROD_HOST.toUpperCase())],
  ])('refuses %s even when DATABASE_BRANCH says staging', (_, target) => {
    expect(() => checkDatabaseTarget(input({ url: target, branch: 'staging' }))).toThrow(
      /Refusing/,
    );
  });

  it.each(['production', 'Production', ' PRODUCTION '])(
    'refuses DATABASE_BRANCH "%s" on any host',
    (branch) => {
      expect(() => checkDatabaseTarget(input({ branch }))).toThrow(/Refusing/);
    },
  );

  it('a shell URL with a .dev.vars branch (or the other way round) is refused', () => {
    expect(() => checkDatabaseTarget(input({ urlFromShell: true }))).toThrow(/same place/);
    expect(() => checkDatabaseTarget(input({ branchFromShell: true }))).toThrow(/same place/);
  });

  it.each(['yes', 'true', 'PRODUCTION', ''])(
    'production needs CONFIRM_PRODUCTION_DB=production exactly, not "%s"',
    (confirm) => {
      expect(() => checkDatabaseTarget(input({ url: url(PROD_HOST), confirm }))).toThrow(
        /Refusing/,
      );
    },
  );

  it('production is allowed with CONFIRM_PRODUCTION_DB=production', () => {
    expect(checkDatabaseTarget(input({ url: url(PROD_HOST), confirm: 'production' })).host).toBe(
      PROD_HOST,
    );
  });

  it('missing values, a placeholder endpoint ID and a malformed URL are refused', () => {
    expect(() => checkDatabaseTarget(input({ url: '' }))).toThrow(/Set DATABASE_URL/);
    expect(() => checkDatabaseTarget(input({ branch: '' }))).toThrow(/Set DATABASE_URL/);
    expect(() => checkDatabaseTarget(input({ productionEndpointId: '<endpoint-id>' }))).toThrow(
      /PRODUCTION_ENDPOINT_ID/,
    );
    expect(() => checkDatabaseTarget(input({ url: 'not a url' }))).toThrow(/not a valid URL/);
  });

  it('never puts the password in its error messages or its result', () => {
    const secretUrl = `postgresql://user:Sup3rSecretPw@${PROD_HOST}/neondb`;
    let message = '';
    try {
      checkDatabaseTarget(input({ url: secretUrl }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Refusing/);
    expect(message).not.toContain('Sup3rSecretPw');
    expect(JSON.stringify(checkDatabaseTarget(input()))).not.toContain('pw');
  });
});
