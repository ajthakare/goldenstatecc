/**
 * The request a function is handling, kept for the length of the request so
 * audit() can say who did it, from which page and on which device without
 * every call site passing the headers along. withTelemetry sets it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHeaders } from '../../middleware/auth';

export interface RequestContext {
  /** Netlify function name, e.g. players-update */
  fn: string;
  headers: RequestHeaders;
  method?: string;
  /** The request URL (v2 functions) or the host it came in on, for the same-site page check */
  url?: string;
  startedAt: number;
  /** See WithTelemetryOptions */
  failures?: 'all' | 'errors-only';
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
