import { assert, assertEquals, assertRejects } from "@std/assert";
import type { DecofileProvider } from "../../engine/decofile/provider.ts";
import { waitUntil } from "./context.ts";
import { installWorkerTelemetry } from "./telemetry.ts";
import {
  analyticsBinding,
  createWorker,
  pageCacheVersion,
  sharedBoot,
  SNAPSHOT_FILE,
  snapshotBuildId,
} from "./worker.ts";

const ctx = () => {
  const kept: Promise<unknown>[] = [];
  return { kept, waitUntil: (p: Promise<unknown>) => void kept.push(p) };
};

const deferred = <T>() => {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const CROSS_REQUEST = new Error(
  "This promise was created by a request that has since ended",
);

Deno.test("sharedBoot: one boot for concurrent requests, kept alive by its request", async () => {
  const app = sharedBoot<string>();
  const d = deferred<string>();
  let starts = 0;
  const start = () => (starts++, d.promise);
  const a = ctx(), b = ctx();
  const pa = app(a, start);
  const pb = app(b, start);
  d.resolve("handler");
  assertEquals(await Promise.all([pa, pb]), ["handler", "handler"]);
  assertEquals(starts, 1);
  assertEquals(a.kept.length, 1); // the starter keeps the boot alive
  assertEquals(b.kept.length, 0);
});

Deno.test("sharedBoot: a waiter boots again when another request's boot fails", async () => {
  const app = sharedBoot<string>();
  const first = deferred<string>();
  let starts = 0;
  const pa = app(ctx(), () => (starts++, first.promise));
  // b waits on a's boot; a's request is cancelled.
  const pb = app(ctx(), () => (starts++, Promise.resolve("rebooted")));
  first.reject(CROSS_REQUEST);
  await assertRejects(() => pa); // the starter's own failure is not retried
  assertEquals(await pb, "rebooted");
  assertEquals(starts, 2);
  // The new boot is shared from now on.
  assertEquals(
    await app(ctx(), () => Promise.reject(new Error("no"))),
    "rebooted",
  );
});

Deno.test("sharedBoot: concurrent waiters share one replacement boot", async () => {
  const app = sharedBoot<string>();
  const first = deferred<string>();
  const second = deferred<string>();
  let starts = 0;
  const start = () => (++starts === 1 ? first.promise : second.promise);
  const a = ctx(), b = ctx(), c = ctx();
  const pa = app(a, start);
  // b and c wait on a's boot; a's request is cancelled.
  const pb = app(b, start);
  const pc = app(c, start);
  first.reject(CROSS_REQUEST);
  await assertRejects(() => pa);
  await new Promise((r) => setTimeout(r, 0)); // let b and c retry
  // One replacement boot, started (and kept alive) by one of the waiters only.
  assertEquals(starts, 2);
  assertEquals(b.kept.length + c.kept.length, 1);
  second.resolve("rebooted");
  assertEquals(await Promise.all([pb, pc]), ["rebooted", "rebooted"]);
  assertEquals(starts, 2);
});

Deno.test("sharedBoot: a failed boot is not cached, and retries only once", async () => {
  const app = sharedBoot<string>();
  await assertRejects(() =>
    app(ctx(), () => Promise.reject(new Error("boom")))
  );
  assertEquals(await app(ctx(), () => Promise.resolve("ok")), "ok");

  const other = sharedBoot<string>();
  const first = deferred<string>();
  const pa = other(ctx(), () => first.promise);
  let starts = 0;
  const pb = other(ctx(), () => (starts++, Promise.reject(new Error("again"))));
  first.reject(CROSS_REQUEST);
  await assertRejects(() => pa);
  await assertRejects(() => pb, Error, "again");
  assertEquals(starts, 1);
});

Deno.test("pageCacheVersion: a rebuild of the same commit gets a new version", () => {
  const env = { BUILD_HASH: "f69f275" };
  const a = {
    [SNAPSHOT_FILE]: JSON.stringify({ build_id: "564a0f", files: {} }),
  };
  const b = {
    [SNAPSHOT_FILE]: JSON.stringify({ build_id: "a0a909", files: {} }),
  };
  assertEquals(pageCacheVersion(env, snapshotBuildId(a)), "f69f275:564a0f");
  assertEquals(pageCacheVersion(env, snapshotBuildId(b)), "f69f275:a0a909");
});

Deno.test("pageCacheVersion: falls back to the deploy id alone", () => {
  assertEquals(
    pageCacheVersion({ BUILD_HASH: "abc" }, snapshotBuildId({})),
    "abc",
  );
  assertEquals(
    pageCacheVersion(
      { DENO_DEPLOYMENT_ID: "dep" },
      snapshotBuildId({ [SNAPSHOT_FILE]: "not json" }),
    ),
    "dep",
  );
});

Deno.test("pageCacheVersion: fast deploy adds the KV decofile revision", () => {
  const env = { BUILD_HASH: "f69f275" };
  assertEquals(
    pageCacheVersion(env, "564a0f", "1y2qi0x"),
    "f69f275:564a0f:1y2qi0x",
  );
  assertEquals(pageCacheVersion(env, undefined, "1y2qi0x"), "f69f275:1y2qi0x");
  // Content alone never turns the cache on.
  assertEquals(pageCacheVersion({}, "564a0f", "1y2qi0x"), "");
});

Deno.test("pageCacheVersion: no deploy id keeps the page cache off", () => {
  assertEquals(pageCacheVersion({}, undefined), "");
  // A snapshot alone doesn't enable it (servePage bypasses "no-version").
  assertEquals(pageCacheVersion({}, "564a0f"), "");
});

const files = {};
const fresh = () => {
  const seen: string[] = [];
  const boot = () => {
    seen.push("boot");
    return Promise.resolve(() => Promise.resolve(new Response("site")));
  };
  return { seen, boot };
};

Deno.test("createWorker: forwards /_dq/* to the analytics binding without booting", async () => {
  const { seen, boot } = fresh();
  const forwarded: Request[] = [];
  const env = {
    DECO_ANALYTICS: {
      fetch: (req: Request) => {
        forwarded.push(req);
        return Promise.resolve(new Response("tag"));
      },
    },
  };
  const worker = createWorker({ files, boot, pageCache: false });
  const req = new Request("https://www.store.com/_dq/a.js?k=1");
  const res = await worker.fetch(req, env, ctx());
  assertEquals(await res.text(), "tag");
  assertEquals(forwarded.length, 1);
  assertEquals(forwarded[0].url, "https://www.store.com/_dq/a.js?k=1");
  assertEquals(seen, []);
});

Deno.test("createWorker: other paths, and /_dq/* without the binding, go to the site", async () => {
  const env = {
    DECO_ANALYTICS: {
      fetch: () => Promise.resolve(new Response("tag")),
    },
  };
  for (
    const [url, workerEnv] of [
      ["https://www.store.com/_dqx", env],
      ["https://www.store.com/p/_dq/a.js", env],
      ["https://www.store.com/_dq/a.js", {}],
    ] as const
  ) {
    const { seen, boot } = fresh();
    const worker = createWorker({ files, boot, pageCache: false });
    const res = await worker.fetch(new Request(url), workerEnv, ctx());
    assertEquals(await res.text(), "site", url);
    assertEquals(seen, ["boot"], url);
  }
});

Deno.test("analyticsBinding: only a binding with fetch", () => {
  assertEquals(analyticsBinding({}), undefined);
  assertEquals(
    analyticsBinding({ DECO_ANALYTICS: "deco-analytics" }),
    undefined,
  );
  const binding = { fetch: () => Promise.resolve(new Response()) };
  assertEquals(analyticsBinding({ DECO_ANALYTICS: binding }), binding);
});

Deno.test("createWorker: one KV decofile provider per boot attempt (a retry never reuses a cancelled one)", async () => {
  const WRAP = Symbol.for("deco.wrapDecofileProvider");
  const g = globalThis as unknown as Record<symbol, unknown> & {
    fetch: typeof fetch;
  };
  const originalFetch = g.fetch;
  const embedded: DecofileProvider = {
    state: () => Promise.resolve({}),
    revision: () => Promise.resolve("embedded"),
    onChange: () => ({ [Symbol.dispose]: () => {} }),
  };
  const providers: Array<[unknown, unknown]> = [];
  let attempts = 0;
  const worker = createWorker({
    files: {},
    pageCache: false,
    boot: () => {
      // deco may ask getProvider more than once in one boot.
      const wrap = g[WRAP] as (p: DecofileProvider) => DecofileProvider;
      providers.push([wrap(embedded), wrap(embedded)]);
      return attempts++ === 0
        ? Promise.reject(CROSS_REQUEST)
        : Promise.resolve(() => Promise.resolve(new Response("ok")));
    },
  });
  const env = {
    DECO_FAST_DEPLOY: "1",
    DECO_KV: { get: () => Promise.resolve(null) },
    BUILD_HASH: "abc",
  };
  try {
    await assertRejects(() =>
      worker.fetch(new Request("https://site.test/"), env, ctx())
    );
    const res = await worker.fetch(
      new Request("https://site.test/"),
      env,
      ctx(),
    );
    assertEquals(await res.text(), "ok");
    assertEquals(providers.length, 2);
    assert(providers[0][0] === providers[0][1], "one per attempt");
    assert(providers[1][0] === providers[1][1], "one per attempt");
    assert(providers[0][0] !== providers[1][0], "a retry gets a fresh one");
  } finally {
    delete g[WRAP];
    g.fetch = originalFetch;
  }
});

Deno.test("createWorker: telemetry of work left for after the response is sent too", async () => {
  const { signals } = installWorkerTelemetry();
  let buffered = 0, sent = 0;
  signals.set("test", {
    intervalMs: 0,
    pending: () => buffered > 0,
    flush: () => (sent += buffered, buffered = 0, Promise.resolve()),
  });
  const background = deferred<void>();
  const worker = createWorker({
    files: {},
    pageCache: false,
    boot: () =>
      Promise.resolve(() => {
        waitUntil(background.promise.then(() => void buffered++));
        return Promise.resolve(new Response("ok"));
      }),
  });
  const originalFetch = globalThis.fetch;
  const request = ctx();
  try {
    const res = await worker.fetch(new Request("http://site/"), {}, request);
    assertEquals(await res.text(), "ok");
    assertEquals(sent, 0);
    background.resolve();
    // Flushing adds its own work to the request while it settles.
    for (let i = 0; i < request.kept.length; i++) await request.kept[i];
    assertEquals(sent, 1);
  } finally {
    globalThis.fetch = originalFetch;
    signals.delete("test");
  }
});
