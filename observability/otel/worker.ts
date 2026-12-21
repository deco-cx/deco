/**
 * OpenTelemetry on a Cloudflare Worker: buffers without timers, sent by the
 * Worker entry after the response (`runtime/workerd/telemetry.ts`).
 *
 * The env vars are the ones the control plane sets on every Worker, also read
 * by `@decocms/blocks`: `DECO_OTEL_{LOGS,TRACES,METRICS}_ENDPOINT` (the full
 * URL) and `DECO_OTEL_AUTH_TOKEN` (the `authorization` header, as is). A signal
 * without an endpoint is off.
 */
import {
  AggregationTemporality,
  InstrumentType,
  JsonLogsSerializer,
  JsonMetricsSerializer,
  JsonTraceSerializer,
  MetricReader,
  type ReadableLogRecord,
  type ReadableSpan,
} from "../../deps.ts";
import {
  type WorkerTelemetry,
  workerTelemetry,
} from "../../runtime/workerd/telemetry.ts";

/** Logs and spans: at most one POST per isolate in this time. */
const BATCH_INTERVAL_MS = 5_000;
const METRICS_INTERVAL_MS = 60_000;
/** Records kept between two exports; the rest is dropped (and counted). */
const MAX_BUFFER = 1_000;
const EXPORT_TIMEOUT_MS = 10_000;

type Signal = "logs" | "traces" | "metrics";

/** POSTs one OTLP/JSON payload, or undefined when the signal is off. */
const exporterFor = (
  telemetry: WorkerTelemetry,
  signal: Signal,
): ((body: Uint8Array | undefined) => Promise<void>) | undefined => {
  const url = Deno.env.get(`DECO_OTEL_${signal.toUpperCase()}_ENDPOINT`);
  if (!url) return undefined;
  const authorization = Deno.env.get("DECO_OTEL_AUTH_TOKEN");
  return async (body) => {
    if (!body) return;
    const res = await telemetry.fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authorization ? { authorization } : {},
      },
      body: body as BodyInit,
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  };
};

/** The part of the SDK's span and log processors that buffers. */
class Buffer<T> {
  private records: T[] = [];
  private dropped = 0;
  constructor(
    private signal: Signal,
    private send: (records: T[]) => Promise<void>,
  ) {}
  readonly intervalMs = BATCH_INTERVAL_MS;
  add(record: T): void {
    if (this.records.length < MAX_BUFFER) this.records.push(record);
    else this.dropped++;
  }
  pending(): boolean {
    return this.records.length > 0;
  }
  async flush(): Promise<void> {
    const { records, dropped } = this;
    this.records = [];
    this.dropped = 0;
    if (dropped > 0) {
      console.warn(
        `[deco/otel] dropped ${dropped} ${this.signal}: buffer full`,
      );
    }
    if (records.length > 0) await this.send(records);
  }
}

/** The signal's buffer. The same one when the site boots again after a failed
 *  boot, so the failed boot's records are still sent. */
const bufferFor = <T>(
  { signals }: WorkerTelemetry,
  signal: Signal,
  send: (records: T[]) => Promise<void>,
): Buffer<T> => {
  const buffer = signals.get(signal) as Buffer<T> | undefined ??
    new Buffer<T>(signal, send);
  signals.set(signal, buffer);
  return buffer;
};

export interface WorkerLogProcessor {
  onEmit(record: ReadableLogRecord): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Log processor for the Worker, or undefined off a Worker / without endpoint. */
export const workerLogProcessor = (
  telemetry: WorkerTelemetry | undefined = workerTelemetry(),
): WorkerLogProcessor | undefined => {
  const post = telemetry && exporterFor(telemetry, "logs");
  if (!post) return undefined;
  const buffer = bufferFor<ReadableLogRecord>(
    telemetry,
    "logs",
    (records) => post(JsonLogsSerializer.serializeRequest(records)),
  );
  return {
    onEmit: (record) => buffer.add(record),
    forceFlush: () => buffer.flush(),
    shutdown: () => buffer.flush(),
  };
};

export interface WorkerSpanProcessor {
  onStart(): void;
  onEnd(span: ReadableSpan): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Span processor for the Worker, or undefined off a Worker / without endpoint. */
export const workerSpanProcessor = (
  telemetry: WorkerTelemetry | undefined = workerTelemetry(),
): WorkerSpanProcessor | undefined => {
  const post = telemetry && exporterFor(telemetry, "traces");
  if (!post) return undefined;
  const buffer = bufferFor<ReadableSpan>(
    telemetry,
    "traces",
    (spans) => post(JsonTraceSerializer.serializeRequest(spans)),
  );
  return {
    onStart: () => {},
    onEnd: (span) => {
      // TraceFlags.SAMPLED, as the SDK's BatchSpanProcessor checks.
      if (span.spanContext().traceFlags & 1) buffer.add(span);
    },
    forceFlush: () => buffer.flush(),
    shutdown: () => buffer.flush(),
  };
};

/**
 * Collects when asked, not on an interval. Delta temporality: a Worker runs in
 * many short-lived isolates, where a cumulative series per isolate would restart
 * all the time. Up-down counters stay cumulative, as the spec asks.
 */
class WorkerMetricReader extends MetricReader {
  constructor() {
    super({
      aggregationTemporalitySelector: (type) =>
        type === InstrumentType.UP_DOWN_COUNTER ||
          type === InstrumentType.OBSERVABLE_UP_DOWN_COUNTER
          ? AggregationTemporality.CUMULATIVE
          : AggregationTemporality.DELTA,
    });
  }
  protected override onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
  protected override onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Metric reader for the Worker, or undefined off a Worker / without endpoint. */
export const workerMetricReader = (
  telemetry: WorkerTelemetry | undefined = workerTelemetry(),
): MetricReader | undefined => {
  const post = telemetry && exporterFor(telemetry, "metrics");
  if (!post) return undefined;
  const reader = new WorkerMetricReader();
  telemetry.signals.set("metrics", {
    intervalMs: METRICS_INTERVAL_MS,
    pending: () => true,
    flush: async () => {
      const { resourceMetrics } = await reader.collect();
      const hasData = resourceMetrics.scopeMetrics.some(({ metrics }) =>
        metrics.some(({ dataPoints }) => dataPoints.length > 0)
      );
      if (hasData) {
        await post(JsonMetricsSerializer.serializeRequest([resourceMetrics]));
      }
    },
  });
  return reader;
};
