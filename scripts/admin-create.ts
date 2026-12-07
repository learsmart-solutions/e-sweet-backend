import { drizzle } from 'drizzle-orm/node-postgres';
import process, { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Client } from 'pg';
import { createAdmin } from '../src/modules/identity';
import { AppError } from '../src/shared/errors';
import { checkDbTarget, describeTarget, readRawTarget } from '../db/target';

/**
 * Creates an admin (the first one, or another) in the database DATABASE_URL points at, after the
 * same production guard as drizzle-kit. Asks for everything on the terminal; the password is not
 * echoed and never passes through arguments, environment or shell history. Run through
 * scripts/admin-create.mjs (npm run admin:create).
 */

const ask = async (question: string): Promise<string> => {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
};

/** Reads one line without echoing it. Ctrl+C aborts. */
const askHidden = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    stdout.write(question);
    let value = '';
    const done = (finish: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      finish();
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') return done(() => resolve(value));
        if (char === '\u0003') return done(() => reject(new Error('Cancelled.')));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });

export const main = async (): Promise<number> => {
  if (!stdin.isTTY) {
    stdout.write(
      'Run this in a terminal: it asks for the password and will not read it from a pipe.\n',
    );
    return 1;
  }

  let target;
  try {
    target = checkDbTarget(readRawTarget());
  } catch (error) {
    stdout.write(`${(error as Error).message}\n`);
    return 1;
  }
  if (target.isProduction && process.env.CONFIRM_PRODUCTION_DB !== 'production') {
    stdout.write(
      `Refusing: ${target.host} is the production database (or DATABASE_BRANCH says ` +
        'production). Set CONFIRM_PRODUCTION_DB=production for this one command if you mean it.\n',
    );
    return 1;
  }
  stdout.write(`admin:create target: ${describeTarget(target)}\n`);

  const email = await ask('Email: ');
  const name = await ask('Name: ');
  const password = await askHidden(
    'Password (8+ characters, an uppercase letter, a symbol, no spaces): ',
  );
  const again = await askHidden('Password again: ');
  if (password !== again) {
    stdout.write('The passwords do not match. Nothing was created.\n');
    return 1;
  }

  const client = new Client({ connectionString: target.url });
  await client.connect();
  try {
    const { id } = await createAdmin(drizzle(client), { email, name, password });
    stdout.write(`Admin created (id ${id}). Sign in on the staff app with this email.\n`);
    return 0;
  } catch (error) {
    if (error instanceof AppError) {
      stdout.write(
        `Not created: ${error.code}${error.field ? ` (${error.field})` : ''}. ${error.message}\n`,
      );
      return 1;
    }
    throw error;
  } finally {
    await client.end();
  }
};
