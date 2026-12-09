import { assertEquals } from "@std/assert";
import { createFlusher, type TelemetrySignal } from "./telemetry.ts";

/** A signal, a clock and a request whose `waitUntil` work the test controls. */
const setup = (intervalMs = 5_000) => {
  let time = 0;
  let pending = true;
  let sent = 0;
  const waits: { ms: number; end: () => void }[] = [];
  const kept: Promise<unknown>[] = [];
  const signal: TelemetrySignal = {
    intervalMs,
    pending: () => pending,
    flush: () => (sent++, Promise.resolve()),
  };
  const flush = createFlusher({ signals: new Map([["logs", signal]]) }, {
    now: () => time,
    sleep: (ms) => new Promise((end) => waits.push({ ms, end })),
  });
  return {
    waits,
    kept,
    sent: () => sent,
    at: (t: number) => void (time = t),
    setPending: (p: boolean) => void (pending = p),
    request: () => flush({ waitUntil: (p) => void kept.push(p) }),
    settle: async () => {
      waits.forEach(({ end }) => end());
      await Promise.all(kept);
    },
  };
};

Deno.test("flusher: the first request sends, in its waitUntil", async () => {
  const t = setup();
  t.request();
  assertEquals(t.waits.map(({ ms }) => ms), [0]);
  assertEquals(t.sent(), 0); // not before the response is returned
  await t.settle();
  assertEquals(t.sent(), 1);
});

Deno.test("flusher: nothing buffered, nothing kept alive", () => {
  const t = setup();
  t.setPending(false);
  t.request();
  assertEquals(t.kept.length, 0);
});

Deno.test("flusher: within the interval, one request waits for its end", async () => {
  const t = setup();
  t.request();
  await t.settle();
  t.at(2_000);
  t.request();
  t.request();
  t.request();
  assertEquals(t.waits.map(({ ms }) => ms), [0, 3_000]);
  t.at(5_000);
  await t.settle();
  assertEquals(t.sent(), 2);
});

Deno.test("flusher: a cancelled request does not stop later exports", async () => {
  const t = setup();
  t.request();
  await t.settle();
  t.at(1_000);
  t.request(); // waits, then its client disconnects: never resumes
  assertEquals(t.waits.length, 2);
  t.at(6_000);
  t.request();
  assertEquals(t.waits.map(({ ms }) => ms), [0, 4_000, 0]);
  t.waits[2].end();
  await t.kept[2];
  assertEquals(t.sent(), 2);
});

Deno.test("flusher: never waits longer than waitUntil allows", async () => {
  const t = setup(60_000);
  t.request();
  await t.settle();
  t.at(10_000);
  t.request();
  assertEquals(t.kept.length, 1);
  t.at(60_000);
  t.request();
  assertEquals(t.kept.length, 2);
});

Deno.test("flusher: a request at the end of the interval replaces the waiting one", async () => {
  const t = setup();
  t.request();
  await t.settle();
  t.at(2_000);
  t.request(); // waits until 5 000
  t.at(5_000);
  t.request(); // sends now
  await t.settle();
  assertEquals(t.sent(), 2); // not 3
  // Records that come after that export get their own.
  t.at(5_001);
  t.request();
  assertEquals(t.waits.map(({ ms }) => ms), [0, 3_000, 0, 4_999]);
});

Deno.test("flusher: a failed export is dropped, with one warning", async () => {
  const kept: Promise<unknown>[] = [];
  const warnings: unknown[] = [];
  let calls = 0;
  const flush = createFlusher({
    signals: new Map([["traces", {
      intervalMs: 0,
      pending: () => true,
      flush: () => (calls++, Promise.reject(new Error("no"))),
    }]]),
  });
  const { warn } = console;
  console.warn = (message: unknown) => void warnings.push(message);
  try {
    for (let i = 0; i < 2; i++) {
      flush({ waitUntil: (p) => void kept.push(p) });
      await Promise.all(kept);
    }
  } finally {
    console.warn = warn;
  }
  assertEquals(calls, 2);
  assertEquals(warnings, ["[deco/otel] could not send traces: no"]);
});
