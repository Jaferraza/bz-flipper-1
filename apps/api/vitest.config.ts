import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Two test projects, deliberately split:
 *
 *  - `logic` runs the ported pure functions (profit, adapter, numeric, config,
 *    services) in plain Node. They need no Worker bindings, so keeping them out
 *    of the Workers pool makes the golden-parity suite fast and keeps the pool's
 *    Wrangler/miniflare version out of the critical path for arithmetic.
 *
 *  - `workers` runs anything that needs a real `env` (D1, fetch mocking, the
 *    scheduled handler) inside workerd. Written with the `cloudflareTest` plugin
 *    form, which is the current API of @cloudflare/vitest-plugin 1.x (the older
 *    `defineWorkersProject` from the pool package's `./config` subpath is gone).
 *
 * The workerd `node:fs` shim cannot reliably read the migration/seed files at
 * test time, so they are read here — in real Node, at config-evaluation time —
 * and injected as `__MIGRATIONS__` and `__SEED_SQL__` globals.
 */
const API_ROOT = resolve(process.cwd());
const MIGRATIONS_DIR = resolve(API_ROOT, 'migrations');

const migrations = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIR, name), 'utf8') }));

const seedSql = readFileSync(resolve(API_ROOT, 'seed', 'development.sql'), 'utf8');

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'logic',
          environment: 'node',
          include: ['test/**/*.logic.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              compatibilityFlags: ['nodejs_compat'],
            },
          }),
        ],
        define: {
          __MIGRATIONS__: JSON.stringify(migrations),
          __SEED_SQL__: JSON.stringify(seedSql),
        },
        test: {
          name: 'workers',
          include: ['test/**/*.workers.test.ts'],
        },
      },
    ],
  },
});
