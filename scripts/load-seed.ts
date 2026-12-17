import { drizzle } from 'drizzle-orm/node-postgres';
import process, { stdout } from 'node:process';
import { Client } from 'pg';
import { runSeed } from '../db/seed';
import { checkDbTarget, describeTarget, readRawTarget } from '../db/target';
import { createAdmin } from '../src/modules/identity';
import { hashPassword } from '../src/modules/identity/common/password';

/**
 * Prepares a throwaway database for the k6 load tests (load/README.md): the sample menu, a store
 * open all day, every day, LOAD_CUSTOMERS signed-up customers with complete profiles and one admin,
 * all with the password in LOAD_TEST_PASSWORD. Safe to run twice.
 *
 * It refuses any database that holds a real person: every user and staff member must already be a
 * load-test account (emails ending in LOAD_EMAIL_DOMAIN), so it can't touch staging or production
 * whatever DATABASE_BRANCH says. A schema-only Neon branch, or a fresh local database, passes.
 * Run through scripts/load-seed.mjs (npm run load:seed).
 */

export const LOAD_EMAIL_DOMAIN = 'load.esweet.test';
const BRANCH_LABEL = /^load(-[a-z0-9]+)*$/;

const count = async (client: Client, sql: string, params: unknown[] = []): Promise<number> =>
  Number((await client.query<{ n: string }>(sql, params)).rows[0]!.n);

export const main = async (): Promise<number> => {
  let target;
  try {
    target = checkDbTarget(readRawTarget());
  } catch (error) {
    stdout.write(`${(error as Error).message}\n`);
    return 1;
  }
  if (target.isProduction || !BRANCH_LABEL.test(target.branch)) {
    stdout.write(
      `Refusing: DATABASE_BRANCH must name a throwaway load-test branch (load, load-test, …), ` +
        `never production. Got "${target.branch}".\n`,
    );
    return 1;
  }
  const password = process.env.LOAD_TEST_PASSWORD ?? '';
  if (!password) {
    stdout.write('Set LOAD_TEST_PASSWORD (the throwaway password every load-test account gets).\n');
    return 1;
  }
  const customers = Number(process.env.LOAD_CUSTOMERS ?? '50');
  if (!Number.isInteger(customers) || customers < 1 || customers > 1000) {
    stdout.write('LOAD_CUSTOMERS must be a whole number from 1 to 1000.\n');
    return 1;
  }
  stdout.write(`load:seed target: ${describeTarget(target)}\n`);

  const client = new Client({ connectionString: target.url });
  await client.connect();
  try {
    const suffix = `%@${LOAD_EMAIL_DOMAIN}`;
    const strangers =
      (await count(client, 'select count(*) as n from users where email not like $1', [suffix])) +
      (await count(client, 'select count(*) as n from staff_users where email not like $1', [
        suffix,
      ]));
    if (strangers > 0) {
      stdout.write(
        `Refusing: this database has ${strangers} account(s) that are not load-test accounts. ` +
          'Use a schema-only Neon branch (load/README.md), never a copy of real data.\n',
      );
      return 1;
    }

    const db = drizzle(client);
    await runSeed(db);
    await client.query(`update store_settings set ordering_paused = false, opening_hours = $1`, [
      JSON.stringify(
        Object.fromEntries(
          ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((day) => [
            day,
            { open: '00:00', close: '24:00' },
          ]),
        ),
      ),
    ]);

    // One hash for every customer: Argon2id is slow on purpose, and these accounts are throwaway.
    const hash = await hashPassword(password);
    for (let i = 1; i <= customers; i += 1) {
      const n = String(i).padStart(4, '0');
      const { rows } = await client.query<{ id: string }>(
        `insert into users (email, email_verified, first_name, last_name, phone, referral_code)
         values ($1, true, 'Load', $2, $3, $4)
         on conflict (email) do update set email = excluded.email
         returning id`,
        [
          `customer${n}@${LOAD_EMAIL_DOMAIN}`,
          `Customer ${n}`,
          `+234801${String(i).padStart(7, '0')}`,
          `LDT-${String(i % 100).padStart(2, '0')}${String.fromCharCode(65 + Math.floor(i / 100))}`,
        ],
      );
      const userId = rows[0]!.id;
      await client.query(
        `insert into user_accounts (account_id, provider_id, user_id, password)
         select $1::text, 'credential', $2::uuid, $3
         where not exists (
           select 1 from user_accounts where user_id = $2::uuid and provider_id = 'credential')`,
        [userId, userId, hash],
      );
    }

    const adminEmail = `admin@${LOAD_EMAIL_DOMAIN}`;
    if (
      (await count(client, 'select count(*) as n from staff_users where email = $1', [
        adminEmail,
      ])) === 0
    ) {
      await createAdmin(db, { email: adminEmail, name: 'Load Admin', password });
    }

    stdout.write(
      `Ready: sample menu, store open 24/7, ${customers} customers ` +
        `(customer0001…@${LOAD_EMAIL_DOMAIN}) and ${adminEmail}.\n`,
    );
    return 0;
  } finally {
    await client.end();
  }
};
