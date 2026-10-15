/**
 * `config.ts` — defaults, env overrides, bounds, and the derived cycle length.
 */

import { describe, expect, it } from 'vitest';
import {
  MIN_SESSION_SECRET_LENGTH,
  estimatedCycleSeconds,
  gateIsConfigured,
  loadConfig,
  staleAfterSeconds,
} from '../src/config';
import type { Env } from '../src/env';

/** Build an Env from a plain record; the D1 binding is unused by config. */
function env(values: Record<string, string> = {}): Env {
  return { DB: {} as D1Database, ...values };
}

describe('loadConfig defaults', () => {
  it('matches plan §7 for every knob', () => {
    const config = loadConfig(env());
    expect(config.apiBaseUrl).toBe('https://api.craftersmc.net');
    expect(config.apiKeyHeader).toBe('X-API-Key');
    expect(config.itemsPerTick).toBe(2);
    expect(config.warmupItemsPerTick).toBe(6);
    expect(config.upstreamWindowMax).toBe(38);
    expect(config.upstreamWindowSeconds).toBe(300);
    expect(config.upstreamRequestDelaySeconds).toBe(2);
    expect(config.upstreamTimeoutSeconds).toBe(15);
    expect(config.upstreamMaxRetries).toBe(3);
    expect(config.staticMetadataTtlSeconds).toBe(43_200);
    expect(config.staleAfterSeconds).toBe(0);
    expect(config.bazaarTaxRate).toBe(0.01);
    expect(config.snapshotRetentionDays).toBe(7);
    expect(config.maxFavorites).toBe(100);
    expect(config.sessionTtlSeconds).toBe(2_592_000);
    expect(config.loginMaxFailuresPerIp).toBe(5);
    expect(config.loginLockSeconds).toBe(900);
    expect(config.loginMaxFailuresGlobal).toBe(30);
    expect(config.loginGlobalWindowSeconds).toBe(600);
    expect(config.enableHeuristicProfitPerHour).toBe(false);
    expect(config.heuristicVolumeWindowHours).toBe(1.0);
    expect(config.refresherEnabled).toBe(true);
  });

  it('trims a trailing slash from the base url', () => {
    expect(loadConfig(env({ CRAFTERSMC_API_BASE_URL: 'https://example.test/' })).apiBaseUrl).toBe(
      'https://example.test',
    );
  });

  it('never defaults a secret to a usable value', () => {
    const config = loadConfig(env());
    expect(config.sitePassword).toBeNull();
    expect(config.sessionSecret).toBeNull();
    expect(config.apiKey).toBe('');
  });

  it('parses booleans the way the Flask config did', () => {
    for (const truthy of ['true', '1', 'yes', 'TRUE', ' 1 ']) {
      expect(
        loadConfig(env({ REFRESHER_ENABLED: truthy })).refresherEnabled,
        `"${truthy}" should be true`,
      ).toBe(true);
    }
    for (const falsy of ['false', '0', 'no', '']) {
      expect(
        loadConfig(env({ REFRESHER_ENABLED: falsy })).refresherEnabled,
        `"${falsy}" should be false`,
      ).toBe(false);
    }
  });
});

describe('loadConfig overrides and bounds', () => {
  it('honours env overrides', () => {
    const config = loadConfig(
      env({ ITEMS_PER_TICK: '1', WARMUP_ITEMS_PER_TICK: '10', MAX_FAVORITES: '5' }),
    );
    expect(config.itemsPerTick).toBe(1);
    expect(config.warmupItemsPerTick).toBe(10);
    expect(config.maxFavorites).toBe(5);
  });

  it('falls back on unparseable numbers instead of producing NaN', () => {
    const config = loadConfig(env({ ITEMS_PER_TICK: 'two', BAZAAR_TAX_RATE: 'half' }));
    expect(config.itemsPerTick).toBe(2);
    expect(config.bazaarTaxRate).toBe(0.01);
  });

  it('clamps values that would break a safety property', () => {
    const config = loadConfig(
      env({
        ITEMS_PER_TICK: '0',
        WARMUP_ITEMS_PER_TICK: '-3',
        UPSTREAM_WINDOW_MAX: '0',
        UPSTREAM_REQUEST_DELAY_SECONDS: '-5',
        UPSTREAM_MAX_RETRIES: '0',
        SNAPSHOT_RETENTION_DAYS: '0',
      }),
    );
    expect(config.itemsPerTick).toBe(1);
    expect(config.warmupItemsPerTick).toBe(1);
    expect(config.upstreamWindowMax).toBe(1);
    expect(config.upstreamRequestDelaySeconds).toBe(0);
    expect(config.upstreamMaxRetries).toBe(1);
    expect(config.snapshotRetentionDays).toBe(1);
  });
});

describe('gateIsConfigured fails closed', () => {
  it('denies when either secret is missing', () => {
    expect(gateIsConfigured(loadConfig(env()))).toBe(false);
    expect(gateIsConfigured(loadConfig(env({ SITE_PASSWORD: '1234' })))).toBe(false);
    expect(
      gateIsConfigured(loadConfig(env({ SESSION_SECRET: 'x'.repeat(48) }))),
    ).toBe(false);
  });

  it('denies when the session secret is too short to be a real key', () => {
    const config = loadConfig(
      env({
        SITE_PASSWORD: '1234',
        SESSION_SECRET: 'x'.repeat(MIN_SESSION_SECRET_LENGTH - 1),
      }),
    );
    expect(gateIsConfigured(config)).toBe(false);
  });

  it('allows when both are present and the secret is long enough', () => {
    const config = loadConfig(
      env({ SITE_PASSWORD: '1234', SESSION_SECRET: 'x'.repeat(MIN_SESSION_SECRET_LENGTH) }),
    );
    expect(gateIsConfigured(config)).toBe(true);
  });
});

describe('derived cycle length', () => {
  it('never hard-codes the catalog size', () => {
    // 285 / 2 = 142.5 -> 143 ticks -> 8580 s = 2 h 23 min
    expect(estimatedCycleSeconds(285, 2)).toBe(8580);
    // 280 / 2 = 140 ticks -> 8400 s = 2 h 20 min
    expect(estimatedCycleSeconds(280, 2)).toBe(8400);
    // 285 / 1 -> 285 ticks -> 4 h 45 min
    expect(estimatedCycleSeconds(285, 1)).toBe(17_100);
  });

  it('handles an empty catalog', () => {
    expect(estimatedCycleSeconds(0, 2)).toBe(0);
  });

  it('derives the stale threshold as twice the cycle when unset', () => {
    const config = loadConfig(env());
    expect(staleAfterSeconds(config, 285)).toBe(2 * 8580);
  });

  it('honours an explicit stale threshold', () => {
    const config = loadConfig(env({ STALE_AFTER_SECONDS: '600' }));
    expect(staleAfterSeconds(config, 285)).toBe(600);
  });
});
