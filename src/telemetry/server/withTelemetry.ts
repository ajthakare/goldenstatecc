/**
 * Wrap a Netlify function so its audit events know who made the request and
 * from where, and so failures are recorded without code in the function:
 *
 *   const handle: Handler = async (event) => { ... };
 *   export const handler = withTelemetry('players-update', handle);
 *
 * Works for classic handlers (event, context) and v2 ones (Request, context).
 * Records `api.request.failed` for a thrown error or a 5xx, and for a refused
 * or invalid change (4xx on anything but GET/HEAD/OPTIONS; 405 and refused
 * reads are skipped as noise). Successful requests write nothing here; their
 * audit events come from the function itself.
 */
import type { AuditOutcome } from '../catalog';
import { audit, redact } from './audit';
import { runWithRequestContext, type RequestContext } from './context';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function failureOutcome(status: number, method = 'GET'): AuditOutcome | null {
  if (status >= 500) return 'error';
  if (status < 400 || status === 405 || READS.has(method.toUpperCase())) return null;
  return status === 401 || status === 403 ? 'denied' : 'invalid';
}

/** The `error` string of a JSON error reply, if short */
function errorText(body: unknown): string | undefined {
  if (typeof body !== 'string' || body.length > 2000) return undefined;
  try {
    const parsed = JSON.parse(body);
    return typeof parsed?.error === 'string' ? redact(parsed.error, 120) : undefined;
  } catch {
    return undefined;
  }
}

export interface WithTelemetryOptions {
  /** 'errors-only': record only crashes and 5xx (for functions that record their own refusals) */
  failures?: 'all' | 'errors-only';
}

async function recordFailure(ctx: RequestContext, status: number, error?: string, errorName?: string) {
  const outcome = failureOutcome(status, ctx.method);
  if (!outcome || (ctx.failures === 'errors-only' && outcome !== 'error')) return;
  await audit('api.request.failed', {
    outcome,
    props: { status, method: ctx.method, durationMs: Date.now() - ctx.startedAt, error, errorName },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withTelemetry<H extends (...args: any[]) => any>(fn: string, handler: H, options: WithTelemetryOptions = {}): H {
  const wrapped = async (...args: Parameters<H>) => {
    const first = args[0];
    const isV2 = typeof Request !== 'undefined' && first instanceof Request;
    const ctx: RequestContext = isV2
      ? { fn, headers: first.headers, method: first.method, url: first.url, startedAt: Date.now(), failures: options.failures }
      : { fn, headers: first?.headers, method: first?.httpMethod, startedAt: Date.now(), failures: options.failures };

    return runWithRequestContext(ctx, async () => {
      let result;
      try {
        result = await handler(...args);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        await recordFailure(ctx, 500, redact(err.message, 120), err.name);
        throw error;
      }
      if (isV2 && result instanceof Response) {
        if (failureOutcome(result.status, ctx.method)) {
          const body = await result.clone().text().catch(() => undefined);
          await recordFailure(ctx, result.status, errorText(body));
        }
      } else if (result && typeof result.statusCode === 'number') {
        await recordFailure(ctx, result.statusCode, errorText(result.body));
      }
      return result;
    });
  };
  return wrapped as H;
}
