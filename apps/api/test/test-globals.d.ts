/**
 * Build-time constants injected by `vitest.config.ts`.
 *
 * The Worker test suite runs inside workerd, where the `node:fs` shim cannot
 * reliably read absolute paths (and Vite rewrites `import.meta.url` into a
 * percent-encoded path). So the config — which evaluates in real Node — reads
 * the migration and seed files and injects their *contents* as globals.
 */

/** `apps/api/migrations/*.sql`, in filename order, as {name, sql}. */
declare const __MIGRATIONS__: { name: string; sql: string }[];

/** The full `apps/api/seed/development.sql` as one string. */
declare const __SEED_SQL__: string;
