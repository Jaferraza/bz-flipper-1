/**
 * The shared-password gate: login, session cookie, throttling, and the gate
 * middleware used by every non-public route (plan §13.1).
 *
 * Fail-closed rules, all enforced here:
 *   * a missing/too-short `SESSION_SECRET` or a missing `SITE_PASSWORD` denies
 *     every login rather than allowing a weaker one;
 *   * the session key is derived from `SESSION_SECRET` **and** `SITE_PASSWORD`,
 *     so rotating either secret invalidates every outstanding cookie;
 *   * the gate returns 401 without touching D1, so an unauthenticated flood
 *     cannot spend the read budget (plan §13.2 "Quota exhaustion").
 */

import { MIN_SESSION_SECRET_LENGTH, gateIsConfigured, type ApiConfig } from './config';
import { isoUtcFromEpochSeconds } from './numeric';

export const SESSION_COOKIE_NAME = 'bz_session';

/** `POST /api/login` bodies larger than this are rejected unread. */
const MAX_LOGIN_BODY_BYTES = 1024;

// ---------------------------------------------------------------------------
// Constant-time comparison
// ---------------------------------------------------------------------------

/**
 * Byte-wise constant-time equality.
 *
 * `crypto.subtle.timingSafeEqual` does not exist on the Workers runtime, so this
 * is a hand-rolled version. It must not short-circuit on the first difference,
 * and it must not leak length through timing either: callers always compare
 * fixed-length values (SHA-256 digests, HMAC tags), so `lengthMismatch` is a
 * belt-and-braces guard rather than a real path.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a[index]! ^ b[index]!;
  }
  return diff === 0;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return new Uint8Array(digest);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array | null {
  try {
    const normalised = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalised + '='.repeat((4 - (normalised.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------

/**
 * The HMAC key: SHA-256 over `SESSION_SECRET` and `SITE_PASSWORD`.
 *
 * Deriving from both is deliberate — it makes "change the password" and "rotate
 * the secret" the same operation from the browser's point of view: every cookie
 * stops verifying. Returns null when the gate is not configured.
 */
async function deriveSessionKey(config: ApiConfig): Promise<CryptoKey | null> {
  if (!gateIsConfigured(config)) return null;
  const material = `${config.sessionSecret!}\u0000${config.sitePassword!}`;
  const keyBytes = await sha256Bytes(material);
  return crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

/** `bz_session=<exp>.<base64url(HMAC-SHA256(key, exp))>` */
export async function createSessionToken(config: ApiConfig, expiresAt: number): Promise<string | null> {
  const key = await deriveSessionKey(config);
  if (key === null) return null;
  const payload = String(expiresAt);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export type SessionVerdict = 'valid' | 'missing' | 'malformed' | 'expired' | 'tampered';

/**
 * Verify a session token. Split into the individual failure reasons so tests can
 * assert *why* a cookie was rejected, while callers only care about `valid`.
 */
export async function verifySessionToken(
  config: ApiConfig,
  token: string | null,
  now: number,
): Promise<SessionVerdict> {
  if (token === null || token === '') return 'missing';

  const separator = token.lastIndexOf('.');
  if (separator <= 0) return 'malformed';

  const payload = token.slice(0, separator);
  const signaturePart = token.slice(separator + 1);

  if (!/^\d+$/.test(payload)) return 'malformed';
  const expiresAt = Number(payload);
  if (!Number.isFinite(expiresAt)) return 'malformed';

  const signature = base64UrlDecode(signaturePart);
  if (signature === null || signature.length !== 32) return 'malformed';

  const key = await deriveSessionKey(config);
  // A gate with no key cannot validate anything; fail closed.
  if (key === null) return 'tampered';

  const expected = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)),
  );
  // Compare the signature before the expiry so a tampered token is never
  // distinguished from a merely expired one by timing.
  if (!constantTimeEqual(signature, expected)) return 'tampered';
  if (expiresAt <= now) return 'expired';
  return 'valid';
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name !== '') out[name] = value;
  }
  return out;
}

/**
 * The session cookie. Flags per plan §13.1:
 * `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=SESSION_TTL_SECONDS`.
 *
 * `Secure` is unconditional: the site is only ever served over HTTPS on
 * `*.pages.dev`, and a cookie that can leak over HTTP is worse than one that is
 * ignored on localhost (where `wrangler pages dev` is http, so a manual
 * browser test of the cookie needs the same host/port but will not send it).
 */
export function buildSessionCookie(token: string, maxAgeSeconds: number): string {
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

export function clearSessionCookie(): string {
  return [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=0',
  ].join('; ');
}

// ---------------------------------------------------------------------------
// CSRF / body guards
// ---------------------------------------------------------------------------

/**
 * Reject a state-changing request whose `Origin` is present and not one of ours.
 *
 * `SameSite=Strict` on the cookie is the primary defence; this is the second
 * one. An absent `Origin` (same-origin fetches from older browsers, and the
 * Node test client) is allowed, which is why the cookie flag carries the weight.
 */
export function originAllowed(request: Request, allowedOrigins: readonly string[]): boolean {
  const origin = request.headers.get('Origin');
  if (origin === null || origin === '') return true;
  return allowedOrigins.includes(origin);
}

/** `Content-Type` must be JSON, per plan §10. Tolerates a charset parameter. */
export function isJsonContentType(request: Request): boolean {
  const header = request.headers.get('Content-Type');
  if (header === null) return false;
  const mediaType = header.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

export interface ParsedBody {
  ok: boolean;
  reason?: 'too_large' | 'not_json' | 'bad_json' | 'not_object';
  value?: Record<string, unknown>;
}

/** Read a JSON object body with the size and type limits in plan §10/§13.1. */
export async function readJsonObject(
  request: Request,
  maxBytes = MAX_LOGIN_BODY_BYTES,
): Promise<ParsedBody> {
  if (!isJsonContentType(request)) return { ok: false, reason: 'not_json' };

  const declaredLength = request.headers.get('Content-Length');
  if (declaredLength !== null && Number(declaredLength) > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, reason: 'bad_json' };
  }

  // Check the real byte length too: Content-Length can be absent or lie.
  if (new TextEncoder().encode(text).length > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'bad_json' };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'not_object' };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

/** A `Store`-shaped view of the throttling queries, to keep auth decoupled. */
export interface AuthThrottleStore {
  countLoginFailuresForIp(ip: string, since: number): Promise<number>;
  countLoginFailuresGlobal(since: number): Promise<number>;
  recordLoginFailure(ip: string, ts: number): Promise<void>;
}

export interface LoginContext {
  config: ApiConfig;
  store: AuthThrottleStore;
  request: Request;
  clientIp: string;
  now: number;
  allowedOrigins: readonly string[];
}

export interface LoginResult {
  status: number;
  body: Record<string, unknown>;
  /** Present on success. */
  sessionCookie?: string;
  headers?: Record<string, string>;
}

/**
 * Verify the shared password and issue a session.
 *
 * Order is deliberate and follows plan §13.1: check CSRF and body shape, then
 * throttle, then compare — so a locked-out attacker cannot even make the server
 * do the (constant-time but still non-trivial) comparison work.
 */
export async function handleLogin(context: LoginContext): Promise<LoginResult> {
  const { config, store, request, clientIp, now, allowedOrigins } = context;

  // 1. Fail closed before doing anything else.
  if (!gateIsConfigured(config)) {
    return { status: 503, body: { error: 'gate_unavailable' } };
  }

  if (!originAllowed(request, allowedOrigins)) {
    return { status: 403, body: { error: 'bad_origin' } };
  }

  const parsed = await readJsonObject(request, MAX_LOGIN_BODY_BYTES);
  if (!parsed.ok) {
    return {
      status: parsed.reason === 'too_large' ? 413 : 400,
      body: { error: 'invalid_request' },
    };
  }

  const submitted = parsed.value!.password;
  if (typeof submitted !== 'string' || submitted === '') {
    return { status: 400, body: { error: 'invalid_request' } };
  }

  // 2. Throttle before comparing. Two independent limits:
  //    per-IP (stops one guesser) and global (stops a distributed one).
  const perIpSince = now - config.loginLockSeconds;
  const globalSince = now - config.loginGlobalWindowSeconds;
  const [perIpFailures, globalFailures] = await Promise.all([
    store.countLoginFailuresForIp(clientIp, perIpSince),
    store.countLoginFailuresGlobal(globalSince),
  ]);

  if (perIpFailures >= config.loginMaxFailuresPerIp) {
    return {
      status: 429,
      body: { error: 'too_many_attempts' },
      headers: { 'Retry-After': String(config.loginLockSeconds) },
    };
  }
  if (globalFailures >= config.loginMaxFailuresGlobal) {
    return {
      status: 429,
      body: { error: 'too_many_attempts' },
      headers: { 'Retry-After': String(config.loginGlobalWindowSeconds) },
    };
  }

  // 3. Constant-time comparison. Hashing both sides first normalises length, so
  //    the comparison cannot leak the password length.
  const expectedDigest = await sha256Bytes(config.sitePassword!);
  const submittedDigest = await sha256Bytes(submitted);
  const matches = constantTimeEqual(expectedDigest, submittedDigest);

  if (!matches) {
    await store.recordLoginFailure(clientIp, now);
    // One generic error for every failure mode.
    return { status: 401, body: { error: 'invalid_credentials' } };
  }

  const expiresAt = now + config.sessionTtlSeconds;
  const token = await createSessionToken(config, expiresAt);
  if (token === null) {
    return { status: 503, body: { error: 'gate_unavailable' } };
  }

  return {
    status: 200,
    body: { authenticated: true, expiresAt, expiresAtIso: isoUtcFromEpochSeconds(expiresAt) },
    sessionCookie: buildSessionCookie(token, config.sessionTtlSeconds),
  };
}

/** `GET /api/session` — public; reports whether the caller holds a valid session. */
export async function handleSessionCheck(
  config: ApiConfig,
  request: Request,
  now: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = parseCookies(request.headers.get('Cookie'))[SESSION_COOKIE_NAME] ?? null;
  const verdict = await verifySessionToken(config, token, now);
  if (verdict === 'valid') return { status: 200, body: { authenticated: true } };
  return { status: 401, body: { authenticated: false, error: 'unauthorized' } };
}

/**
 * The gate. Returns null when the request may proceed, or the 401 to send.
 *
 * No D1 access happens here, by design (plan §13.2): an unauthenticated flood
 * must stay cheap and must not consume the read budget.
 */
export async function requireSession(
  config: ApiConfig,
  request: Request,
  now: number,
): Promise<Response | null> {
  const token = parseCookies(request.headers.get('Cookie'))[SESSION_COOKIE_NAME] ?? null;
  const verdict = await verifySessionToken(config, token, now);

  if (verdict === 'valid') return null;

  return Response.json(
    { error: 'unauthorized' },
    {
      status: 401,
      headers: {
        // Never let a shared cache hold a gated response, and never let the
        // 401 itself be cached.
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie',
      },
    },
  );
}

/** Reported by `/api/status` so a missing secret is visible, not silent. */
export function gateStatus(config: ApiConfig): {
  configured: boolean;
  sessionSecretLength: number;
  minimumSessionSecretLength: number;
} {
  return {
    configured: gateIsConfigured(config),
    sessionSecretLength: config.sessionSecret?.length ?? 0,
    minimumSessionSecretLength: MIN_SESSION_SECRET_LENGTH,
  };
}
