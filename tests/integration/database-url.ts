/**
 * The integration tests' database. Read from the shell only (never .dev.vars), and refused unless
 * it is a local database whose name ends in _test, so a test run can never touch a Neon branch:
 * the concurrency tests commit and truncate for real.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export const testDatabaseUrl = (): string => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'Integration tests need DATABASE_URL in the shell, pointing at a local Postgres database ' +
        'whose name ends in _test (e.g. esweet_test). .dev.vars is not read.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }

  const database = decodeURIComponent(parsed.pathname.slice(1));
  // Host and database name only: the URL can hold a password.
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing: integration tests only run against localhost, not ${parsed.hostname}.`,
    );
  }
  if (!/_test$/.test(database)) {
    throw new Error(`Refusing: the database name must end in _test (got "${database}").`);
  }
  return url;
};
