/**
 * Pages Function: the thin `/api/*` proxy to the Worker.
 *
 * The browser only ever talks to this Pages origin. This function holds no
 * business logic, makes no upstream calls, and carries no secrets — it just
 * forwards to the `BACKEND` service binding (which is the only way the Worker is
 * reachable: it has no public hostname). Authentication is enforced in the
 * Worker, never here.
 *
 * Method allowlist is a first line of defence so a rogue request cannot reach
 * the Worker with an unexpected verb; the Worker repeats the real enforcement.
 */

interface Env {
  BACKEND: Fetcher;
}

const WRITABLE = new Set(['/api/favorites', '/api/login', '/api/logout']);

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const { pathname } = new URL(request.url);

  const readOnly = request.method === 'GET' || request.method === 'HEAD';
  const writable = request.method === 'POST' && WRITABLE.has(pathname);
  if (!readOnly && !writable) {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST' } });
  }

  const headers = new Headers(request.headers);
  // Always overwrite: the Worker uses this for login throttling and must never
  // trust a client-supplied value.
  headers.set('X-BZ-Client-IP', request.headers.get('CF-Connecting-IP') ?? '');

  try {
    // Cookie in, Set-Cookie / ETag / Cache-Control out, all untouched.
    return await env.BACKEND.fetch(new Request(request, { headers }));
  } catch {
    return Response.json({ error: 'backend_unavailable' }, { status: 502 });
  }
};
