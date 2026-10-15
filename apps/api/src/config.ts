/**
 * Worker configuration.
 *
 * The non-secret operating knobs from plan §7 live here as typed defaults rather
 * than as `[vars]` entries, because Wrangler does not inherit top-level vars into
 * a named environment (`--env staging`) — a var set only at the top level would
 * silently be missing in staging. Environment variables still override every
 * value, so `wrangler.jsonc` `vars` and `wrangler secret put` both work.
 *
 * Secrets (`CRAFTERSMC_API_KEY`, `SITE_PASSWORD`, `SESSION_SECRET`) are read only
 * from the environment and are never defaulted to a usable value: the gate fails
 * closed and the refresher never calls upstream without them.
 */

import type { Env } from './env';

export interface ApiConfig {
  apiBaseUrl: string;
  /** Empty means "no credential configured": never call upstream. */
  apiKey: string;
  apiKeyHeader: string;
  upstreamTimeoutSeconds: number;
  upstreamMaxRetries: number;
  upstreamRequestDelaySeconds: number;
  upstreamWindowMax: number;
  upstreamWindowSeconds: number;

  itemsPerTick: number;
  warmupItemsPerTick: number;

  staticMetadataTtlSeconds: number;
  /** 0 means "derive from the cycle length": 2 x ceil(N / itemsPerTick) * 60. */
  staleAfterSeconds: number;

  bazaarTaxRate: number;
  snapshotRetentionDays: number;
  maxFavorites: number;

  sessionTtlSeconds: number;
  loginMaxFailuresPerIp: number;
  loginLockSeconds: number;
  loginMaxFailuresGlobal: number;
  loginGlobalWindowSeconds: number;

  enableHeuristicProfitPerHour: boolean;
  heuristicVolumeWindowHours: number;

  refresherEnabled: boolean;

  /**
   * Extra origins allowed to POST (CSRF check). Normally empty: Pages preview
   * deployments and production both POST to the origin they are served from.
   */
  extraAllowedOrigins: string[];

  /** Secrets; `null` when unset, which the gate treats as "deny everyone". */
  sitePassword: string | null;
  sessionSecret: string | null;
}

function readString(env: Env, key: keyof Env, fallback: string): string {
  const raw = env[key];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  return raw.trim();
}

function readInt(env: Env, key: keyof Env, fallback: number): number {
  const raw = env[key];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.trunc(parsed);
}

function readFloat(env: Env, key: keyof Env, fallback: number): number {
  const raw = env[key];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Boolean parsing matches the Flask config's
 * `os.getenv(name, "false").lower() in ("true", "1", "yes")`.
 *
 * An empty string is therefore FALSE, not "fall back to the default": Flask's
 * `os.getenv` returns `""` when the variable is present but empty, and the
 * membership test then fails. Only an absent variable takes the fallback.
 */
function readBool(env: Env, key: keyof Env, fallback: boolean): boolean {
  const raw = env[key];
  if (typeof raw !== 'string') return fallback;
  const normalised = raw.trim().toLowerCase();
  return normalised === 'true' || normalised === '1' || normalised === 'yes';
}

function readSecret(env: Env, key: keyof Env): string | null {
  const raw = env[key];
  if (typeof raw !== 'string' || raw === '') return null;
  return raw;
}

/**
 * Comma-separated list of additional origins permitted to POST.
 *
 * Same-origin is always allowed, so this exists only for unusual deployments
 * (for example a staging Pages project calling a production Worker). It is a
 * list, never a wildcard: `*` would defeat the CSRF check it feeds.
 */
function readOrigins(env: Env): string[] {
  const raw = env.ALLOWED_ORIGINS;
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin !== '' && origin !== '*');
}

/** Minimum length that makes a session HMAC key meaningfully unguessable. */
export const MIN_SESSION_SECRET_LENGTH = 32;

export function loadConfig(env: Env): ApiConfig {
  const config: ApiConfig = {
    apiBaseUrl: readString(env, 'CRAFTERSMC_API_BASE_URL', 'https://api.craftersmc.net')
      .replace(/\/+$/, ''),
    apiKey: readString(env, 'CRAFTERSMC_API_KEY', ''),
    apiKeyHeader: readString(env, 'CRAFTERSMC_API_KEY_HEADER', 'X-API-Key'),

    upstreamTimeoutSeconds: readFloat(env, 'UPSTREAM_TIMEOUT_SECONDS', 15),
    upstreamMaxRetries: readInt(env, 'UPSTREAM_MAX_RETRIES', 3),
    upstreamRequestDelaySeconds: readFloat(env, 'UPSTREAM_REQUEST_DELAY_SECONDS', 2),
    upstreamWindowMax: readInt(env, 'UPSTREAM_WINDOW_MAX', 38),
    upstreamWindowSeconds: readInt(env, 'UPSTREAM_WINDOW_SECONDS', 300),

    itemsPerTick: readInt(env, 'ITEMS_PER_TICK', 2),
    warmupItemsPerTick: readInt(env, 'WARMUP_ITEMS_PER_TICK', 6),

    staticMetadataTtlSeconds: readInt(env, 'STATIC_METADATA_TTL_SECONDS', 43_200),
    staleAfterSeconds: readInt(env, 'STALE_AFTER_SECONDS', 0),

    bazaarTaxRate: readFloat(env, 'BAZAAR_TAX_RATE', 0.01),
    snapshotRetentionDays: readInt(env, 'SNAPSHOT_RETENTION_DAYS', 7),
    maxFavorites: readInt(env, 'MAX_FAVORITES', 100),

    sessionTtlSeconds: readInt(env, 'SESSION_TTL_SECONDS', 2_592_000),
    loginMaxFailuresPerIp: readInt(env, 'LOGIN_MAX_FAILURES_PER_IP', 5),
    loginLockSeconds: readInt(env, 'LOGIN_LOCK_SECONDS', 900),
    loginMaxFailuresGlobal: readInt(env, 'LOGIN_MAX_FAILURES_GLOBAL', 30),
    loginGlobalWindowSeconds: readInt(env, 'LOGIN_GLOBAL_WINDOW_SECONDS', 600),

    enableHeuristicProfitPerHour: readBool(env, 'ENABLE_HEURISTIC_PROFIT_PER_HOUR', false),
    heuristicVolumeWindowHours: readFloat(env, 'HEURISTIC_VOLUME_WINDOW_HOURS', 1.0),

    refresherEnabled: readBool(env, 'REFRESHER_ENABLED', true),

    extraAllowedOrigins: readOrigins(env),

    sitePassword: readSecret(env, 'SITE_PASSWORD'),
    sessionSecret: readSecret(env, 'SESSION_SECRET'),
  };

  return applyBounds(config);
}

/**
 * Clamp values that would otherwise break a safety property. Each clamp is
 * deliberate: a zero `itemsPerTick` would stall the rotation forever, and a
 * negative delay or window would invert the rate guard.
 */
function applyBounds(config: ApiConfig): ApiConfig {
  if (config.itemsPerTick < 1) config.itemsPerTick = 1;
  if (config.warmupItemsPerTick < 1) config.warmupItemsPerTick = 1;
  if (config.upstreamWindowMax < 1) config.upstreamWindowMax = 1;
  if (config.upstreamWindowSeconds < 1) config.upstreamWindowSeconds = 1;
  if (config.upstreamRequestDelaySeconds < 0) config.upstreamRequestDelaySeconds = 0;
  if (config.upstreamTimeoutSeconds <= 0) config.upstreamTimeoutSeconds = 15;
  if (config.upstreamMaxRetries < 1) config.upstreamMaxRetries = 1;
  if (config.maxFavorites < 0) config.maxFavorites = 0;
  if (config.snapshotRetentionDays < 1) config.snapshotRetentionDays = 1;
  return config;
}

/**
 * True when the gate can function at all. A missing or too-short secret denies
 * every login rather than allowing a weak one (plan §3.11).
 */
export function gateIsConfigured(config: ApiConfig): boolean {
  return (
    config.sitePassword !== null &&
    config.sessionSecret !== null &&
    config.sessionSecret.length >= MIN_SESSION_SECRET_LENGTH
  );
}

/**
 * Derived full-cycle length in seconds: `ceil(N / itemsPerTick) * 60`.
 *
 * The catalog size is never hard-coded (plan §2); N is always passed in from the
 * measured catalog.
 */
export function estimatedCycleSeconds(catalogSize: number, itemsPerTick: number): number {
  const perTick = itemsPerTick < 1 ? 1 : itemsPerTick;
  const ticks = Math.ceil(catalogSize / perTick);
  return ticks * 60;
}

/**
 * `STALE_AFTER_SECONDS`, defaulting to twice the cycle length when unset to 0
 * (plan §7). A catalog that is empty yields 0, which callers treat as "nothing
 * can be stale yet".
 */
export function staleAfterSeconds(config: ApiConfig, catalogSize: number): number {
  if (config.staleAfterSeconds > 0) return config.staleAfterSeconds;
  if (catalogSize <= 0) return 0;
  return 2 * estimatedCycleSeconds(catalogSize, config.itemsPerTick);
}
