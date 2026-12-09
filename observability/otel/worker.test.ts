// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "@std/assert";
import { installWorkerTelemetry } from "../../runtime/workerd/telemetry.ts";

const ENV = {
  DECO_OTEL_LOGS_ENDPOINT: "https://ingest.test/v1/logs",
  DECO_OTEL_TRACES_ENDPOINT: "https://ingest.test/v1/traces",
  DECO_OTEL_METRICS_ENDPOINT: "https://ingest.test/v1/metrics",
  DECO_OTEL_AUTH_TOKEN: "Bearer site-token",
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://ignored.test",
  OTEL_SAMPLING_CONFIG: btoa(JSON.stringify({ defaultRatio: 1 })),
};

/** deco as a Worker evaluates it: the hook is installed, then the bundle. */
const boot = async () => {
  const telemetry = installWorkerTelemetry();
  const sent: { url: string; auth: string | null; body: any }[] = [];
  let status = 200;
  telemetry.fetch = ((url: string, init: RequestInit) => {
    sent.push({
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: JSON.parse(new TextDecoder().decode(init.body as Uint8Array)),
    });
    return Promise.resolve(new Response("{}", { status }));
  }) as typeof fetch;
  for (const [k, v] of Object.entries(ENV)) Deno.env.set(k, v);
  const config = await import("./config.ts");
  const { meter } = await import("./metrics.ts");
  return {
    ...config,
    meter,
    sent,
    answer: (s: number) => void (status = s),
    flush: async () => {
      sent.length = 0;
      for (const signal of telemetry.signals) {
        if (signal.pending()) await signal.flush();
      }
      return [...sent];
    },
  };
};

Deno.test("on a Worker, logs, spans and metrics are sent on flush", async () => {
  const deco = await boot();
  assertEquals(deco.OTEL_IS_ENABLED, false); // no timer-based exporter

  const requests = deco.meter.createCounter("requests");
  deco.logger.error("boom", { code: 42 });
  deco.tracer.startActiveSpan("page", (span) => span.end());
  requests.add(2);
  assertEquals(deco.sent.length, 0); // only buffered

  const bySignal: Record<string, any> = Object.fromEntries(
    (await deco.flush()).map((r) => [r.url.split("/").pop(), r]),
  );
  assertEquals(Object.keys(bySignal).sort(), ["logs", "metrics", "traces"]);
  for (const { auth } of Object.values(bySignal)) {
    assertEquals(auth, "Bearer site-token");
  }
  const [log] = bySignal.logs.body.resourceLogs[0].scopeLogs[0].logRecords;
  assertEquals(log.body, { stringValue: "boom" });
  assertEquals(log.severityText, "ERROR");
  const [span] = bySignal.traces.body.resourceSpans[0].scopeSpans[0].spans;
  assertEquals(span.name, "page");
  assert(/^[0-9a-f]{32}$/.test(span.traceId));
  const point = (body: any) =>
    body.resourceMetrics[0].scopeMetrics.flatMap((s: any) => s.metrics)
      .find((m: any) => m.name === "requests")?.sum;
  assertEquals(point(bySignal.metrics.body).dataPoints[0].asDouble, 2);
  assertEquals(point(bySignal.metrics.body).aggregationTemporality, 1); // delta

  // What was sent is gone; the export itself was not traced.
  assertEquals(await deco.flush(), []);

  // Delta: only what came since.
  requests.add(3);
  const [metrics] = await deco.flush();
  assertEquals(point(metrics.body).dataPoints[0].asDouble, 3);
});

Deno.test("a full buffer and a rejected export never throw; one warning, no token", async () => {
  const deco = await boot();
  const warnings: string[] = [];
  const { warn } = console, { log } = console;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
  console.log = () => {};
  try {
    deco.answer(401);
    for (let i = 0; i < 1_200; i++) deco.logger.info(`log ${i}`);
    const [logs] = await deco.flush();
    assertEquals(
      logs.body.resourceLogs[0].scopeLogs[0].logRecords.length,
      1_000,
    );
    deco.logger.info("again");
    await deco.flush();
  } finally {
    console.warn = warn;
    console.log = log;
  }
  assertEquals(warnings, [
    "[deco/otel] dropped 200 logs: buffer full",
    "[deco/otel] could not send logs: HTTP 401",
  ]);
});
