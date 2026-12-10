// Runs before `npm run deploy:production`. Refuses to deploy while the production config still
// holds a <PLACEHOLDER>, or from anything but a clean, up-to-date main. It reads no secret.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import ts from 'typescript';

const problems = [];
const say = (stream, line) => stream.write(`${line}\n`);

const parsed = ts.parseConfigFileTextToJson(
  'wrangler.jsonc',
  readFileSync('wrangler.jsonc', 'utf8'),
);
if (parsed.error) {
  say(process.stderr, 'wrangler.jsonc does not parse.');
  process.exit(1);
}
const production = parsed.config.env?.production;
if (!production) problems.push('wrangler.jsonc has no env.production.');

const isPlaceholder = (value) => typeof value === 'string' && /^<.*>$/.test(value);
for (const [key, value] of Object.entries(production?.vars ?? {})) {
  if (isPlaceholder(value)) problems.push(`env.production.vars.${key} is still ${value}.`);
}
for (const binding of production?.hyperdrive ?? []) {
  if (isPlaceholder(binding.id)) {
    problems.push(`env.production Hyperdrive id is still ${binding.id}.`);
  }
}
if (production?.vars?.APP_ENV !== 'production') {
  problems.push('env.production APP_ENV is not "production".');
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
try {
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch !== 'main') problems.push(`On branch ${branch}: deploy production from main only.`);
  if (git('status', '--porcelain', '--untracked-files=no') !== '') {
    problems.push('The working tree has uncommitted changes.');
  }
  git('fetch', '--quiet', 'origin', 'main');
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) {
    problems.push('Local main is not the same commit as origin/main: pull first.');
  }
} catch {
  problems.push('Could not check the git branch (is git installed and this a clone?).');
}

if (problems.length > 0) {
  say(process.stderr, 'Not deploying to production:');
  for (const problem of problems) say(process.stderr, `  - ${problem}`);
  process.exit(1);
}
say(process.stdout, 'Production config checked: no placeholders, clean main at origin/main.');
