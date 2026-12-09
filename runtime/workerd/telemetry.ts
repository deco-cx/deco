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
  /** Sends what is buffered. Rejects when it could not. */
  flush(): Promise<void>;
}

export interface WorkerTelemetry {
  /** The runtime's own `fetch`: an export must not be traced or logged. */
  fetch: typeof fetch;
  /** By name, so a boot that runs again after a failed one replaces its signals
   *  instead of adding to them. */
  signals: Map<string, TelemetrySignal>;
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
    signals: new Map(),
  };

/** `waitUntil` gets 30 s after the response. A longer wait is left to a later
 *  request, and what an isolate buffered is lost if none comes: with a 60 s
 *  interval (metrics), that is the last up to 60 s of an isolate. */
const MAX_WAIT_MS = 20_000;

/**
 * Schedules the exports a request has to keep alive. Each signal is sent at most
 * once per `intervalMs`: right away when the interval has passed, otherwise one
 * request per interval waits for it to end, so the last records of a quiet
 * isolate are sent too (up to `MAX_WAIT_MS`). A failed export is dropped, with
 * one warning per signal and isolate.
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
  const state = new Map<
    string,
    { sent: number; waiting: number; warned: boolean }
  >();
  return (ctx) => {
    for (const [name, signal] of signals) {
      if (!signal.pending()) continue;
      const current = state.get(name) ??
        { sent: -Infinity, waiting: -Infinity, warned: false };
      state.set(name, current);
      const at = now();
      const wait = Math.max(0, current.sent + signal.intervalMs - at);
      if (wait > 0) {
        if (wait > MAX_WAIT_MS || current.waiting >= current.sent) continue;
        current.waiting = at;
      } else {
        current.sent = at;
      }
      const { sent } = current;
      ctx.waitUntil(
        (async () => {
          // At least one turn of the event loop: spans end after the handler
          // returns its response.
          await sleep(wait);
          // Another request sent while this one waited, these records included.
          if (wait > 0 && current.sent !== sent) return;
          current.sent = now();
          await signals.get(name)?.flush();
        })().catch((err) => {
          if (current.warned) return;
          current.warned = true;
          // `console`, not deco's logger: its records would be exported too.
          console.warn(
            `[deco/otel] could not send ${name}: ${err?.message ?? err}`,
          );
        }),
      );
    }
  };
}
