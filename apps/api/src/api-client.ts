/**
 * Upstream client — port of `app/api_client.py`, with the retry policy changed
 * on purpose.
 *
 * Two endpoints only, and their path prefixes are asymmetric (the catalog lives
 * under `/v1/resources/...`, item details do not) — see docs/API_NOTES.md:
 *
 *   GET /v1/resources/skyblock/bazaar/items
 *   GET /v1/skyblock/bazaar/{itemId}/details
 *
 * Deliberate difference from the Flask client: **no retries here.**
 *
 * The Python client retried 429/503/network errors in-process with jittered
 * backoff. Under the hosted design a full rotation cycle is ~2 h 20 min, so a
 * failed fetch is simply retried on the next cycle and in-tick retries only
 * spend CPU (10 ms/invocation on the Free plan) and upstream quota for no gain.
 * The error taxonomy is preserved exactly, because the tick's behaviour is keyed
 * off it (plan §9 error table).
 */

import type { BazaarItemReply } from './models';

export type UpstreamErrorKind =
  | 'rate_limited'
  | 'invalid_id'
  | 'auth'
  | 'not_populated'
  | 'unavailable'
  | 'network'
  | 'invalid_response';

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: UpstreamErrorKind,
    readonly status: number | null = null,
    /** Seconds, from `Retry-After` or the body's `retryAfter`. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  apiKey: string;
  apiKeyHeader: string;
  timeoutSeconds: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

/** Matches the User-Agent the Flask client sent. */
const USER_AGENT = 'CraftersMC-Bazaar-Flip-Dashboard/1.0';

export class CraftersMcClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** True when a credential is configured; without one, never call upstream. */
  get hasCredential(): boolean {
    return this.options.apiKey !== '';
  }

  private headers(): Headers {
    const headers = new Headers({
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    });
    // Credential injection is isolated here, as it was in the Python client.
    if (this.options.apiKey !== '') {
      headers.set(this.options.apiKeyHeader, this.options.apiKey);
    }
    return headers;
  }

  /**
   * One request, with the status taxonomy mapped onto `UpstreamError` kinds.
   *
   * `AbortSignal.timeout` is the Workers equivalent of `requests`' `timeout=`.
   */
  private async request(path: string): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    let response: Response;

    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(this.options.timeoutSeconds * 1000),
      });
    } catch (error) {
      // Timeouts and DNS/TLS failures both land here; the tick treats them the
      // same way (a failure for that item, retried next cycle).
      const reason = error instanceof Error ? error.name : 'unknown';
      throw new UpstreamError(`Network error accessing ${url} (${reason})`, 'network');
    }

    if (response.status === 429) {
      throw new UpstreamError(
        `Rate limited (429) for ${url}`,
        'rate_limited',
        429,
        await this.readRetryAfter(response),
      );
    }
    if (response.status === 400) {
      throw new UpstreamError(`Invalid item ID or bad request (400) for ${url}`, 'invalid_id', 400);
    }
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError(
        `API key missing, invalid or insufficient scope (${response.status}) for ${url}`,
        'auth',
        response.status,
      );
    }
    if (response.status === 404) {
      throw new UpstreamError(`Data not populated yet (404) for ${url}`, 'not_populated', 404);
    }
    if (response.status >= 500) {
      throw new UpstreamError(
        `Upstream service error (${response.status}) for ${url}`,
        'unavailable',
        response.status,
      );
    }
    if (!response.ok) {
      throw new UpstreamError(
        `Unexpected upstream status ${response.status} for ${url}`,
        'invalid_response',
        response.status,
      );
    }

    try {
      return await response.json();
    } catch {
      throw new UpstreamError(`Upstream returned invalid JSON for ${url}`, 'invalid_response');
    }
  }

  /** `Retry-After` header, else the body's `retryAfter`. Never throws. */
  private async readRetryAfter(response: Response): Promise<number | null> {
    const header = response.headers.get('Retry-After');
    if (header !== null) {
      const parsed = Number(header.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
    try {
      const body = (await response.clone().json()) as unknown;
      if (body !== null && typeof body === 'object' && 'retryAfter' in body) {
        const value = (body as Record<string, unknown>).retryAfter;
        const parsed = typeof value === 'number' ? value : Number(value);
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch {
      // Body was not JSON; no retry hint available.
    }
    return null;
  }

  /**
   * `get_bazaar_items` — the catalog.
   *
   * Tolerates a bare array, `{items: [...]}` and `{data: [...]}`, as the Python
   * client did. The live endpoint returns `{success, items}` (docs/API_NOTES.md).
   * Item ids are returned VERBATIM: casing is never normalised (plan §3.9).
   */
  async getBazaarItems(): Promise<string[]> {
    const data = await this.request('/v1/resources/skyblock/bazaar/items');

    if (Array.isArray(data)) return data.map((entry) => String(entry));

    if (data !== null && typeof data === 'object') {
      const record = data as Record<string, unknown>;
      if (Array.isArray(record.items)) return record.items.map((entry) => String(entry));
      if (Array.isArray(record.data)) return record.data.map((entry) => String(entry));
    }

    throw new UpstreamError('Invalid items list structure returned from upstream', 'invalid_response');
  }

  /**
   * `get_bazaar_item_details` — one item's order book.
   *
   * `success` must be truthy: `success: false` is a failure, never data, even
   * though the HTTP status is 200.
   */
  async getBazaarItemDetails(itemId: string): Promise<BazaarItemReply> {
    // URL-encode: ids are used verbatim, so any character the catalog returns
    // must survive the path.
    const path = `/v1/skyblock/bazaar/${encodeURIComponent(itemId)}/details`;
    const data = await this.request(path);

    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new UpstreamError(`Malformed response for item ${itemId}`, 'invalid_response');
    }

    const record = data as Record<string, unknown>;
    if (!record.success) {
      const cause = typeof record.cause === 'string' ? record.cause : 'unknown';
      throw new UpstreamError(
        `Upstream returned success=false for item ${itemId}: ${cause}`,
        'invalid_response',
      );
    }

    return record as BazaarItemReply;
  }
}
