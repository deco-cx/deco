/**
 * Sends OpenTelemetry data from a Worker.
 *
 * On Deno the SDK's batch processors export on a timer. On workerd a timer dies
 * with the request that set it, so nothing is ever exported. Here the site
 * bundle only buffers (`observability/otel/worker.ts`) and the Worker entry
 * flushes after the response, inside the request's `waitUntil`.
 *
 * This module is evaluated in workerd's global scope, before the Deno shim, and
 * is embedded twice (Worker entry and site bundle): no I/O at module level, and
 * the shared state lives on `globalThis`.
 */
import type { ExecutionContextLike } from "./context.ts";

/** One signal's buffer (logs, traces or metrics). */
export interface TelemetrySignal {
  /** Minimum time between two exports of this signal, per isolate. */
  intervalMs: number;
  /** Whether there is anything to send. */
  pending(): boolean;
  /** Sends what is buffered. */
  flush(): Promise<void>;
}

export interface WorkerTelemetry {
  /** The runtime's own `fetch`: an export must not be traced or logged. */
  fetch: typeof fetch;
  signals: Set<TelemetrySignal>;
}

const KEY = Symbol.for("deco.workerd.telemetry");
const shared = globalThis as unknown as Record<
  symbol,
  WorkerTelemetry | undefined
>;

/** Set only on a Worker, before the site bundle is evaluated. */
export const workerTelemetry = (): WorkerTelemetry | undefined => shared[KEY];

/** Called by `createWorker` before anything wraps `globalThis.fetch`. */
export const installWorkerTelemetry = (): WorkerTelemetry =>
  shared[KEY] ??= {
    fetch: globalThis.fetch.bind(globalThis),
    signals: new Set(),
  };

/** `waitUntil` gets 30 s after the response: a longer wait is left to a later
 *  request. */
const MAX_WAIT_MS = 20_000;

/**
 * Schedules the exports a request has to keep alive. Each signal is sent at most
 * once per `intervalMs`: right away when the interval has passed, otherwise one
 * request per interval waits for it to end, so the last records of a quiet
 * isolate are sent too.
 *
 * Only timestamps are kept between requests. A flag or a promise would stay set
 * forever if its request were cancelled, and stop the exports for good.
 */
export function createFlusher(
  { signals }: Pick<WorkerTelemetry, "signals">,
  {
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  }: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): (ctx: ExecutionContextLike) => void {
  const state = new Map<TelemetrySignal, { sent: number; waiting: number }>();
  return (ctx) => {
    for (const signal of signals) {
      if (!signal.pending()) continue;
      let s = state.get(signal);
      if (!s) state.set(signal, s = { sent: -Infinity, waiting: -Infinity });
      const current = s;
      const at = now();
      const wait = Math.max(0, current.sent + signal.intervalMs - at);
      if (wait > 0) {
        if (wait > MAX_WAIT_MS || current.waiting >= current.sent) continue;
        current.waiting = at;
      } else {
        current.sent = at;
      }
      ctx.waitUntil(
        (async () => {
          // At least one turn of the event loop: spans end after the handler
          // returns its response.
          await sleep(wait);
          current.sent = now();
          await signal.flush();
        })().catch(() => {}),
      );
    }
  };
}
