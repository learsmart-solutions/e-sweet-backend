// npm run load:config: writes wrangler.loadtest.json (git-ignored), the config for the temporary
// load-test Worker "e-sweet-api-loadtest". It is the staging environment with two changes: its own
// Worker name and the Hyperdrive config for the throwaway Neon branch (LOAD_HYPERDRIVE_ID). Same
// code, same crons, its own secrets. Delete the Worker and the branch when done (load/README.md).
import { readFileSync, writeFileSync } from 'node:fs';
import { env, exit, stdout } from 'node:process';
import ts from 'typescript';

const id = env.LOAD_HYPERDRIVE_ID ?? '';
if (!/^[0-9a-f]{32}$/.test(id)) {
  stdout.write(
    'Set LOAD_HYPERDRIVE_ID to the load-test Hyperdrive config id (32 hex characters).\n',
  );
  exit(1);
}

const parsed = ts.parseConfigFileTextToJson(
  'wrangler.jsonc',
  readFileSync('wrangler.jsonc', 'utf8'),
);
if (parsed.error) throw new Error('wrangler.jsonc does not parse');
const { env: environments, ...base } = parsed.config;
const staging = environments.staging;
const stagingHyperdrive = staging.hyperdrive[0].id;
if (id === stagingHyperdrive || environments.production.hyperdrive[0].id === id) {
  stdout.write('Refusing: that is the staging or production Hyperdrive config.\n');
  exit(1);
}

const config = {
  ...base,
  $schema: 'node_modules/wrangler/config-schema.json',
  name: 'e-sweet-api-loadtest',
  workers_dev: true,
  hyperdrive: [{ binding: 'HYPERDRIVE', id }],
  secrets: staging.secrets,
  vars: staging.vars,
};
writeFileSync('wrangler.loadtest.json', `${JSON.stringify(config, null, 2)}\n`);
stdout.write('Wrote wrangler.loadtest.json for Worker e-sweet-api-loadtest.\n');
