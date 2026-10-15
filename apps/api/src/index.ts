/**
 * Worker entry point: `fetch` for `/api/*` and `scheduled` for the refresh tick.
 *
 * There is no public hostname for this Worker (`workers_dev=false`,
 * `preview_urls=false`, no routes). Only the Pages project reaches it, through
 * the `BACKEND` service binding.
 */

import { loadConfig } from './config';
import { handleRequest } from './routes';
import { runTick } from './refresher';
import type { Env } from './env';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const config = loadConfig(env);
    try {
      return await handleRequest(request, env, config);
    } catch (error) {
      // Never leak internals to a caller (plan §13.2 "Errors"): the detail goes
      // to Workers Logs, the response stays generic.
      console.error('unhandled_request_error', {
        path: new URL(request.url).pathname,
        method: request.method,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      return Response.json(
        { error: 'internal_error' },
        { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
      );
    }
  },

  /**
   * Cron entry point. Fires every minute (plan §7: `* * * * *`).
   *
   * The tick is the ONLY code that calls CraftersMC (plan §3.1, acceptance
   * criterion 1). Failures are caught here so a broken tick can never turn into
   * a cron-level error storm.
   */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    try {
      const summary = await runTick(env, controller.scheduledTime / 1000);
      console.log('refresh_tick', summary);
    } catch (error) {
      console.error('refresh_tick_failed', {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  },
} satisfies ExportedHandler<Env>;
