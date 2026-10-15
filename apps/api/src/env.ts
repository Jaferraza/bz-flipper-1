/**
 * Worker bindings and environment.
 *
 * Kept hand-written for now: `wrangler types` writes `worker-configuration.d.ts`
 * from `wrangler.jsonc`, but the placeholder `database_id` values in that file
 * prevent a clean generation pass until Phase 5 creates the real databases.
 * Regenerate with `pnpm --filter bz-flip-api types` once they exist.
 */

export interface Env {
  /** D1 database binding. */
  DB: D1Database;

  // --- vars (wrangler.jsonc) ---
  CRAFTERSMC_API_BASE_URL?: string;
  CRAFTERSMC_API_KEY_HEADER?: string;
  REFRESHER_ENABLED?: string;
  ALLOWED_ORIGINS?: string;

  // --- optional tuning vars (config.ts holds the defaults) ---
  ITEMS_PER_TICK?: string;
  WARMUP_ITEMS_PER_TICK?: string;
  UPSTREAM_WINDOW_MAX?: string;
  UPSTREAM_WINDOW_SECONDS?: string;
  UPSTREAM_REQUEST_DELAY_SECONDS?: string;
  UPSTREAM_TIMEOUT_SECONDS?: string;
  UPSTREAM_MAX_RETRIES?: string;
  STATIC_METADATA_TTL_SECONDS?: string;
  STALE_AFTER_SECONDS?: string;
  BAZAAR_TAX_RATE?: string;
  SNAPSHOT_RETENTION_DAYS?: string;
  MAX_FAVORITES?: string;
  SESSION_TTL_SECONDS?: string;
  LOGIN_MAX_FAILURES_PER_IP?: string;
  LOGIN_LOCK_SECONDS?: string;
  LOGIN_MAX_FAILURES_GLOBAL?: string;
  LOGIN_GLOBAL_WINDOW_SECONDS?: string;
  ENABLE_HEURISTIC_PROFIT_PER_HOUR?: string;
  HEURISTIC_VOLUME_WINDOW_HOURS?: string;

  // --- secrets (never in wrangler.jsonc) ---
  CRAFTERSMC_API_KEY?: string;
  SITE_PASSWORD?: string;
  SESSION_SECRET?: string;
}
