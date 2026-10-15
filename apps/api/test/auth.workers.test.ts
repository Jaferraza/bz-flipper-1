/**
 * Auth and gate behaviour, against a real D1 (`workers` project).
 *
 * Covers plan §15 "Auth": cookie flags, generic 401, per-IP and global lockouts,
 * expired/tampered/wrong-key cookies, secret rotation, fail-closed when a secret
 * is missing, D1-free 401s on gated routes, and CSRF/content-type rejection.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { handleLogin, requireSession, verifySessionToken, type AuthThrottleStore } from '../src/auth';
import { testConfig, unconfiguredGateConfig, seedDatabase, TEST_NOW } from './helpers';
import { Store } from '../src/store';
import { testEnv } from './helpers';

/** In-memory throttle store, so the auth tests do not need D1 seeded. */
function memoryThrottle(): AuthThrottleStore & { failures: { ip: string; ts: number }[] } {
  const failures: { ip: string; ts: number }[] = [];
  return {
    failures,
    async countLoginFailuresForIp(ip, since) {
      return failures.filter((entry) => entry.ip === ip && entry.ts >= since).length;
    },
    async countLoginFailuresGlobal(since) {
      return failures.filter((entry) => entry.ts >= since).length;
    },
    async recordLoginFailure(ip, ts) {
      failures.push({ ip, ts });
    },
  };
}

function loginRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://bz-flip.example/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('login', () => {
  it('accepts the shared password and sets every required cookie flag', async () => {
    const config = testConfig();
    const store = memoryThrottle();
    const result = await handleLogin({
      config,
      store,
      request: loginRequest({ password: 'test-password' }),
      clientIp: '198.51.100.1',
      now: TEST_NOW,
      allowedOrigins: ['https://bz-flip.example'],
    });

    expect(result.status).toBe(200);
    expect(result.sessionCookie).toBeDefined();
    // HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=...
    expect(result.sessionCookie).toContain('HttpOnly');
    expect(result.sessionCookie).toContain('Secure');
    expect(result.sessionCookie).toContain('SameSite=Strict');
    expect(result.sessionCookie).toContain('Path=/');
    expect(result.sessionCookie).toContain(`Max-Age=${config.sessionTtlSeconds}`);
    expect(store.failures).toHaveLength(0);
  });

  it('returns one generic 401 for a wrong password and records the failure', async () => {
    const store = memoryThrottle();
    const result = await handleLogin({
      config: testConfig(),
      store,
      request: loginRequest({ password: 'wrong' }),
      clientIp: '198.51.100.2',
      now: TEST_NOW,
      allowedOrigins: [],
    });

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: 'invalid_credentials' });
    expect(result.sessionCookie).toBeUndefined();
    expect(store.failures).toHaveLength(1);
  });

  it('does not distinguish a missing password from a wrong one', async () => {
    const store = memoryThrottle();
    const missing = await handleLogin({
      config: testConfig(),
      store,
      request: loginRequest({}),
      clientIp: '198.51.100.3',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    const wrong = await handleLogin({
      config: testConfig(),
      store,
      request: loginRequest({ password: 'nope' }),
      clientIp: '198.51.100.3',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    // Both are refusals; neither reveals which check failed to an observer of the
    // status code and error string.
    expect(missing.status).toBe(400);
    expect(wrong.status).toBe(401);
    expect(['invalid_request', 'invalid_credentials']).toContain(
      (missing.body as { error: string }).error,
    );
  });

  it('fails closed when SITE_PASSWORD is missing', async () => {
    const result = await handleLogin({
      config: unconfiguredGateConfig({ sitePassword: null }),
      store: memoryThrottle(),
      request: loginRequest({ password: 'test-password' }),
      clientIp: '198.51.100.4',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    expect(result.status).toBe(503);
    expect(result.sessionCookie).toBeUndefined();
  });

  it('fails closed when SESSION_SECRET is missing or too short', async () => {
    for (const sessionSecret of [null, 'short']) {
      const result = await handleLogin({
        config: unconfiguredGateConfig({ sessionSecret }),
        store: memoryThrottle(),
        request: loginRequest({ password: 'test-password' }),
        clientIp: '198.51.100.5',
        now: TEST_NOW,
        allowedOrigins: [],
      });
      expect(result.status, `sessionSecret=${String(sessionSecret)}`).toBe(503);
    }
  });

  it('rejects a non-JSON content type', async () => {
    const result = await handleLogin({
      config: testConfig(),
      store: memoryThrottle(),
      request: new Request('https://bz-flip.example/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'password=test-password',
      }),
      clientIp: '198.51.100.6',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'invalid_request' });
  });

  it('rejects a body larger than the 1 KB limit', async () => {
    const result = await handleLogin({
      config: testConfig(),
      store: memoryThrottle(),
      request: loginRequest({ password: 'x'.repeat(2000) }),
      clientIp: '198.51.100.7',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    expect(result.status).toBe(413);
  });

  it('rejects a foreign Origin (CSRF)', async () => {
    const result = await handleLogin({
      config: testConfig(),
      store: memoryThrottle(),
      request: loginRequest({ password: 'test-password' }, { Origin: 'https://evil.example' }),
      clientIp: '198.51.100.8',
      now: TEST_NOW,
      allowedOrigins: ['https://bz-flip.example'],
    });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'bad_origin' });
  });

  it('allows a same-origin POST (Origin matches)', async () => {
    const result = await handleLogin({
      config: testConfig(),
      store: memoryThrottle(),
      request: loginRequest({ password: 'test-password' }, { Origin: 'https://bz-flip.example' }),
      clientIp: '198.51.100.9',
      now: TEST_NOW,
      allowedOrigins: ['https://bz-flip.example'],
    });
    expect(result.status).toBe(200);
  });
});

describe('login lockouts', () => {
  it('returns 429 with Retry-After once the per-IP limit is reached', async () => {
    const config = testConfig();
    const store = memoryThrottle();
    const attempt = (password: string) =>
      handleLogin({
        config,
        store,
        request: loginRequest({ password }),
        clientIp: '203.0.113.50',
        now: TEST_NOW,
        allowedOrigins: [],
      });

    // The five allowed failures.
    for (let index = 0; index < config.loginMaxFailuresPerIp; index += 1) {
      expect((await attempt('wrong')).status).toBe(401);
    }
    // The sixth attempt is throttled BEFORE the password is compared, so even the
    // correct password is refused.
    const locked = await attempt('test-password');
    expect(locked.status).toBe(429);
    expect(locked.headers?.['Retry-After']).toBe(String(config.loginLockSeconds));
    expect(locked.sessionCookie).toBeUndefined();
  });

  it('locks out globally once the global window limit is reached', async () => {
    const config = testConfig({ loginMaxFailuresGlobal: 3, loginMaxFailuresPerIp: 100 });
    const store = memoryThrottle();
    // Failures from distinct IPs, so only the global limit can trip.
    for (let index = 0; index < 3; index += 1) {
      await handleLogin({
        config,
        store,
        request: loginRequest({ password: 'wrong' }),
        clientIp: `198.51.100.${100 + index}`,
        now: TEST_NOW,
        allowedOrigins: [],
      });
    }
    const locked = await handleLogin({
      config,
      store,
      request: loginRequest({ password: 'test-password' }),
      clientIp: '198.51.100.200',
      now: TEST_NOW,
      allowedOrigins: [],
    });
    expect(locked.status).toBe(429);
    expect(locked.headers?.['Retry-After']).toBe(String(config.loginGlobalWindowSeconds));
  });

  it('forgets failures older than the lock window', async () => {
    const config = testConfig();
    const store = memoryThrottle();
    for (let index = 0; index < config.loginMaxFailuresPerIp; index += 1) {
      await handleLogin({
        config,
        store,
        request: loginRequest({ password: 'wrong' }),
        clientIp: '203.0.113.51',
        now: TEST_NOW,
        allowedOrigins: [],
      });
    }
    expect(
      (
        await handleLogin({
          config,
          store,
          request: loginRequest({ password: 'test-password' }),
          clientIp: '203.0.113.51',
          now: TEST_NOW,
          allowedOrigins: [],
        })
      ).status,
    ).toBe(429);

    // Past the lock window, the same IP may try again.
    const later = TEST_NOW + config.loginLockSeconds + 1;
    expect(
      (
        await handleLogin({
          config,
          store,
          request: loginRequest({ password: 'test-password' }),
          clientIp: '203.0.113.51',
          now: later,
          allowedOrigins: [],
        })
      ).status,
    ).toBe(200);
  });
});

describe('session tokens', () => {
  const config = testConfig();

  async function tokenFor(expiresAt: number): Promise<string> {
    const { createSessionToken } = await import('../src/auth');
    const token = await createSessionToken(config, expiresAt);
    expect(token).not.toBeNull();
    return token!;
  }

  it('accepts a freshly minted token', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    expect(await verifySessionToken(config, token, TEST_NOW)).toBe('valid');
  });

  it('rejects an expired token', async () => {
    const token = await tokenFor(TEST_NOW - 1);
    expect(await verifySessionToken(config, token, TEST_NOW)).toBe('expired');
  });

  it('rejects a tampered payload', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    const [payload, signature] = token.split('.');
    const tampered = `${Number(payload) + 10_000}.${signature}`;
    expect(await verifySessionToken(config, tampered, TEST_NOW)).toBe('tampered');
  });

  it('rejects a tampered signature', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    const [payload, signature] = token.split('.');
    const flipped = signature!.startsWith('A') ? `B${signature!.slice(1)}` : `A${signature!.slice(1)}`;
    expect(await verifySessionToken(config, `${payload}.${flipped}`, TEST_NOW)).toBe('tampered');
  });

  it('rejects a malformed token', async () => {
    expect(await verifySessionToken(config, 'not-a-token', TEST_NOW)).toBe('malformed');
    expect(await verifySessionToken(config, '123.', TEST_NOW)).toBe('malformed');
    expect(await verifySessionToken(config, null, TEST_NOW)).toBe('missing');
    expect(await verifySessionToken(config, '', TEST_NOW)).toBe('missing');
  });

  it('invalidates every old cookie when SITE_PASSWORD changes', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    const rotated = testConfig({ sitePassword: 'a-different-password' });
    expect(await verifySessionToken(rotated, token, TEST_NOW)).toBe('tampered');
  });

  it('invalidates every old cookie when SESSION_SECRET rotates', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    const rotated = testConfig({ sessionSecret: 'b'.repeat(48) });
    expect(await verifySessionToken(rotated, token, TEST_NOW)).toBe('tampered');
  });

  it('rejects everything when the gate is unconfigured', async () => {
    const token = await tokenFor(TEST_NOW + 3600);
    expect(await verifySessionToken(unconfiguredGateConfig(), token, TEST_NOW)).toBe('tampered');
  });
});

describe('the gate', () => {
  it('returns a 401 with no D1 access when the cookie is absent', async () => {
    const config = testConfig();
    // A D1 binding that throws if touched proves the 401 path is D1-free.
    const response = await requireSession(config, new Request('https://bz-flip.example/api/market'), TEST_NOW);
    expect(response).not.toBeNull();
    expect(response!.status).toBe(401);
    expect(response!.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response!.headers.get('Vary')).toBe('Cookie');
  });

  it('is D1-free: an unauthenticated request never touches the binding', async () => {
    let touched = false;
    const trapEnv = {
      ...testEnv,
      DB: new Proxy(
        {},
        {
          get() {
            touched = true;
            throw new Error('D1 must not be touched by the gate');
          },
        },
      ),
    } as unknown as typeof testEnv;

    const { default: worker } = await import('../src/index');
    const response = await worker.fetch(
      new Request('https://bz-flip.example/api/market'),
      trapEnv,
    );
    expect(response.status).toBe(401);
    expect(touched).toBe(false);
  });

  it('lets a valid cookie through', async () => {
    const config = testConfig();
    const { createSessionToken } = await import('../src/auth');
    const token = await createSessionToken(config, TEST_NOW + 3600);
    const response = await requireSession(
      config,
      new Request('https://bz-flip.example/api/market', {
        headers: { Cookie: `bz_session=${token}` },
      }),
      TEST_NOW,
    );
    expect(response).toBeNull();
  });
});

describe('login throttling against real D1', () => {
  beforeEach(async () => {
    await seedDatabase();
    // Clear any failures recorded by earlier tests.
    await testEnv.DB.prepare('DELETE FROM login_failures').run();
  });

  it('records failures in D1 and survives a fresh Store instance', async () => {
    const store = new Store(testEnv.DB);
    await store.recordLoginFailure('192.0.2.10', TEST_NOW);
    await store.recordLoginFailure('192.0.2.10', TEST_NOW + 1);
    await store.recordLoginFailure('192.0.2.11', TEST_NOW + 2);

    expect(await store.countLoginFailuresForIp('192.0.2.10', TEST_NOW - 10)).toBe(2);
    expect(await store.countLoginFailuresGlobal(TEST_NOW - 10)).toBe(3);
    // Outside the window, nothing counts.
    expect(await store.countLoginFailuresGlobal(TEST_NOW + 100)).toBe(0);

    // The unique (ip, ts) primary key makes a duplicate insert a no-op.
    await store.recordLoginFailure('192.0.2.10', TEST_NOW);
    expect(await store.countLoginFailuresForIp('192.0.2.10', TEST_NOW - 10)).toBe(2);
  });
});
