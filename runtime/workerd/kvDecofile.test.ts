import { assertEquals } from "@std/assert";
import type { DecofileProvider } from "../../engine/decofile/provider.ts";
import { runWithExecutionContext } from "./context.ts";
import {
  KV_READ_INTERVAL_MS,
  kvDecofileProvider,
  normalizePath,
  POLL_INTERVAL_MS,
  REDIRECT_TTL_MS,
  revisionOf,
} from "./kvDecofile.ts";
import { fastDeployFromEnv } from "./worker.ts";

const ID = "abc123";

/** An in-memory KV that counts reads. */
function memoryKV(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  const reads: string[] = [];
  return {
    data,
    reads,
    get: (key: string) => {
      reads.push(key);
      return Promise.resolve(data.get(key) ?? null);
    },
  };
}

const embedded: DecofileProvider = {
  state: () => Promise.resolve({ home: { from: "embedded" } }),
  revision: () => Promise.resolve("embedded-rev"),
  onChange: () => ({ [Symbol.dispose]: () => {} }),
};

/** The hash `index:redirects:<id>` holds for a normalized path. */
const hashOf = (path: string) => parseInt(revisionOf(path), 36);

/** Runs `fn` as a request and waits for everything it handed to waitUntil. */
async function request<T>(fn: () => Promise<T>): Promise<T> {
  const pending: Promise<unknown>[] = [];
  const result = await runWithExecutionContext(
    { waitUntil: (p) => pending.push(p) },
    fn,
  );
  // One can hand over another while it runs.
  while (pending.length > 0) await Promise.all(pending.splice(0));
  return result;
}

const V1 = JSON.stringify({ home: { v: 1 } });
const V2 = JSON.stringify({ home: { v: 2 } });

Deno.test("serves the decofile from KV and swaps it on a new revision", async () => {
  const kv = memoryKV({
    [`decofile:${ID}`]: V1,
    [`index:revision:${ID}`]: revisionOf(V1),
  });
  let t = 0;
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });
  let changes = 0;
  provider.onChange(() => {
    changes++;
  });

  assertEquals(await request(() => provider.state()), { home: { v: 1 } });
  assertEquals(
    await request(() => provider.revision()),
    `kv:${revisionOf(V1)}`,
  );
  assertEquals(provider.kvRevision(), revisionOf(V1));

  kv.data.set(`decofile:${ID}`, V2);
  kv.data.set(`index:revision:${ID}`, revisionOf(V2));
  // Within the read interval: still the old decofile.
  t = KV_READ_INTERVAL_MS - 1;
  assertEquals(await request(() => provider.state()), { home: { v: 1 } });
  // After it: this request starts the poll, the next one sees the swap.
  t += POLL_INTERVAL_MS;
  await request(() => provider.state());
  assertEquals(await request(() => provider.state()), { home: { v: 2 } });
  assertEquals(provider.kvRevision(), revisionOf(V2));
  assertEquals(changes, 1);
});

Deno.test("a new revision next to a stale cached snapshot never pins the old content", async () => {
  // KV caches each key separately per data center: the revision key can be
  // fresh while the snapshot is still the cached old one.
  const kv = memoryKV({
    [`decofile:${ID}`]: V1,
    [`index:revision:${ID}`]: revisionOf(V1),
  });
  let t = 0;
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });
  let changes = 0;
  provider.onChange(() => {
    changes++;
  });
  await request(() => provider.state());

  kv.data.set(`index:revision:${ID}`, revisionOf(V2)); // snapshot still V1
  t = KV_READ_INTERVAL_MS;
  await request(() => provider.state());
  assertEquals(provider.kvRevision(), revisionOf(V1), "not advanced");
  assertEquals(changes, 0);

  kv.data.set(`decofile:${ID}`, V2); // the cached copy expires
  t = KV_READ_INTERVAL_MS * 2;
  await request(() => provider.state());
  assertEquals(await request(() => provider.state()), { home: { v: 2 } });
  assertEquals(changes, 1);
});

Deno.test("revisionOf matches @decocms/blocks' djb2Hex", () => {
  // Reference values from packages/blocks/src/sdk/djb2.ts.
  assertEquals(revisionOf(V1), "1y2qi0x");
  assertEquals(revisionOf("Liga Retrô ✓"), "yc54o6");
});

Deno.test("falls back to the embedded decofile when KV has none", async () => {
  const provider = kvDecofileProvider({
    kv: memoryKV(),
    deploymentId: ID,
    fallback: embedded,
  });
  assertEquals(await request(() => provider.state()), {
    home: { from: "embedded" },
  });
  assertEquals(await request(() => provider.revision()), "embedded-rev");
  assertEquals(provider.kvRevision(), undefined);
});

Deno.test("falls back to the embedded decofile when KV fails", async () => {
  const provider = kvDecofileProvider({
    kv: { get: () => Promise.reject(new Error("KV down")) },
    deploymentId: ID,
    fallback: embedded,
  });
  assertEquals(await request(() => provider.state()), {
    home: { from: "embedded" },
  });
});

Deno.test("exact redirects: matched by source as written, cached for the TTL", async () => {
  const kv = memoryKV({
    [`redirect:${ID}:/old`]: JSON.stringify([
      { from: "/Old", to: "/upper", status: 307 },
      { from: "/old", to: "/new", status: 301, discardQueryParameters: true },
    ]),
  });
  let t = 0;
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });

  assertEquals(await provider.exactRedirect!("/old"), {
    to: "/new",
    type: "permanent",
    discardQueryParameters: true,
  });
  assertEquals(await provider.exactRedirect!("/Old"), {
    to: "/upper",
    type: "temporary",
  });
  // Same key, no rule written for this exact source: Fresh would not match.
  assertEquals(await provider.exactRedirect!("/OLD"), null);
  assertEquals(await provider.exactRedirect!("/missing"), null);

  const reads = () =>
    kv.reads.filter((key) => key === `redirect:${ID}:/missing`).length;
  await provider.exactRedirect!("/missing");
  assertEquals(reads(), 1, "a miss is cached too");
  t = REDIRECT_TTL_MS + 1;
  await provider.exactRedirect!("/missing");
  assertEquals(reads(), 2);
});

Deno.test("exact redirects: a malformed value or an over-long key is no redirect", async () => {
  const kv = memoryKV({ [`redirect:${ID}:/bad`]: "[null]" });
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
  });
  assertEquals(await provider.exactRedirect!("/bad"), null);
  const reads = kv.reads.length;
  assertEquals(await provider.exactRedirect!(`/${"a".repeat(600)}`), null);
  assertEquals(kv.reads.length, reads, "never asked KV");
});

Deno.test("exact redirects: a KV failure is no redirect", async () => {
  const provider = kvDecofileProvider({
    kv: { get: () => Promise.reject(new Error("KV down")) },
    deploymentId: ID,
    fallback: embedded,
  });
  assertEquals(await provider.exactRedirect!("/old"), null);
});

Deno.test("normalizePath matches @decocms/blocks' KV key", () => {
  assertEquals(normalizePath("/Foo/Bar/"), "/foo/bar");
  assertEquals(normalizePath("foo"), "/foo");
  assertEquals(normalizePath("https://site.com/A/"), "/a");
  assertEquals(normalizePath("/"), "/");
});

Deno.test("fastDeployFromEnv needs the flag, a KV binding and an id", () => {
  const kv = memoryKV();
  assertEquals(fastDeployFromEnv({ DECO_KV: kv, BUILD_HASH: ID }), null);
  assertEquals(
    fastDeployFromEnv({ DECO_FAST_DEPLOY: "1", DECO_KV: "x", BUILD_HASH: ID }),
    null,
  );
  assertEquals(fastDeployFromEnv({ DECO_FAST_DEPLOY: "1", DECO_KV: kv }), null);
  assertEquals(
    fastDeployFromEnv({
      DECO_FAST_DEPLOY: "true",
      DECO_KV: kv,
      BUILD_HASH: ID,
    }),
    { kv, deploymentId: ID },
  );
  const on = { DECO_FAST_DEPLOY: "1", DECO_KV: kv, BUILD_HASH: ID };
  assertEquals(
    fastDeployFromEnv({ ...on, DECO_SITE_NAME: "a", DECO_SITE_TOKEN: "s" }),
    { kv, deploymentId: ID, owner: { site: "a", secret: "s" } },
  );
  assertEquals(
    fastDeployFromEnv({ ...on, DECO_SITE_NAME: "a", DECO_CRYPTO_KEY: "k" })
      ?.owner,
    { site: "a", secret: "k" },
  );
  assertEquals(
    fastDeployFromEnv({ ...on, DECO_SITE_NAME: "a" }),
    { kv, deploymentId: ID },
    "no secret, nothing shared",
  );
});

Deno.test("exact redirects: with an index, a path without one never reads KV", async () => {
  const kv = memoryKV({
    [`redirect:${ID}:/old`]: JSON.stringify({ to: "/new", status: 301 }),
    [`index:redirects:${ID}`]: JSON.stringify([hashOf("/old")]),
  });
  let t = 0;
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });
  for (let i = 0; i < 50; i++) {
    assertEquals(await provider.exactRedirect!(`/p/${i}`), null);
  }
  assertEquals(kv.reads, [`index:redirects:${ID}`]);
  assertEquals((await provider.exactRedirect!("/Old/"))?.to, "/new");

  // A redirect added later shows once the index is read again.
  kv.data.set(
    `redirect:${ID}:/p/1`,
    JSON.stringify({ to: "/x", status: 307 }),
  );
  kv.data.set(
    `index:redirects:${ID}`,
    JSON.stringify([hashOf("/old"), hashOf("/p/1")]),
  );
  t = REDIRECT_TTL_MS;
  assertEquals((await provider.exactRedirect!("/p/1"))?.to, "/x");
});

Deno.test("exact redirects: an index that fails to load is not asked for on every request", async () => {
  const INDEX = `index:redirects:${ID}`;
  let asked = 0;
  const provider = kvDecofileProvider({
    kv: {
      get: (key) => {
        if (key !== INDEX) return Promise.resolve(null);
        asked++;
        return Promise.reject(new Error("KV down"));
      },
    },
    deploymentId: ID,
    fallback: embedded,
    now: () => 0,
  });
  for (const path of ["/a", "/b", "/c"]) {
    assertEquals(await provider.exactRedirect!(path), null);
  }
  assertEquals(asked, 1);
});

Deno.test("exact redirects: one request reads an expired index, whatever it holds", async () => {
  const INDEX = `index:redirects:${ID}`;
  const kv = memoryKV({ [INDEX]: "[]" });
  let t = 0;
  const provider = kvDecofileProvider({
    kv,
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });
  const visit = (paths: string[]) =>
    Promise.all(paths.map((path) => provider.exactRedirect!(path)));
  const indexReads = () => kv.reads.filter((key) => key === INDEX).length;

  await visit(["/a"]);
  for (t = 10_000; t <= REDIRECT_TTL_MS; t += 10_000) {
    await visit(["/b", "/c", "/d"]);
  }
  assertEquals(indexReads(), 2, "one a minute, not one per request");
  assertEquals(kv.reads.length, 2);

  // Malformed: every path is looked up by key, and the index isn't read again
  // on each request.
  kv.data.set(INDEX, "{oops");
  t = REDIRECT_TTL_MS * 3;
  await visit(["/e"]);
  await visit(["/f"]);
  assertEquals(indexReads(), 3);
  assertEquals(kv.reads.slice(-2), [
    `redirect:${ID}:/e`,
    `redirect:${ID}:/f`,
  ]);
});

Deno.test("exact redirects: an outage doesn't cost an index read per request once one is known", async () => {
  const INDEX = `index:redirects:${ID}`;
  const kv = memoryKV({ [INDEX]: JSON.stringify([hashOf("/old")]) });
  let down = false;
  let asked = 0;
  let t = 0;
  const provider = kvDecofileProvider({
    kv: {
      get: (key) => {
        if (key === INDEX) asked++;
        return down ? Promise.reject(new Error("KV down")) : kv.get(key);
      },
    },
    deploymentId: ID,
    fallback: embedded,
    now: () => t,
  });
  await provider.exactRedirect!("/a");
  assertEquals(asked, 1);

  // Long idle, so nobody's claim covers the others.
  down = true;
  t = REDIRECT_TTL_MS * 10;
  for (const path of ["/b", "/c", "/d"]) await provider.exactRedirect!(path);
  assertEquals(asked, 2);

  // Back up: read again once the pause is over.
  down = false;
  kv.data.set(INDEX, JSON.stringify([hashOf("/new")]));
  kv.data.set(`redirect:${ID}:/new`, JSON.stringify({ to: "/x", status: 301 }));
  t += 5_000;
  assertEquals((await provider.exactRedirect!("/new"))?.to, "/x");
  assertEquals(asked, 3);
});

Deno.test("exact redirects: an index holding anything but hashes is no index", async () => {
  const provider = kvDecofileProvider({
    kv: memoryKV({
      [`index:redirects:${ID}`]: JSON.stringify(["/old"]),
      [`redirect:${ID}:/old`]: JSON.stringify({ to: "/x", status: 301 }),
    }),
    deploymentId: ID,
    fallback: embedded,
    now: () => 0,
  });
  assertEquals((await provider.exactRedirect!("/old"))?.to, "/x");
});

// --- The isolates of a data center share their KV reads ---

const OWNER = { site: "store", secret: "s" };

/** Runs `fn` with a Cache API shared by every provider it creates. */
async function withDataCenter(
  fn: (copies: Map<string, Response>) => Promise<void>,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const copies = new Map<string, Response>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        match: (key: string) => Promise.resolve(copies.get(key)?.clone()),
        put: async (key: string, res: Response) => {
          const body = await res.arrayBuffer();
          copies.set(key, new Response(body, { headers: res.headers }));
        },
        ...overrides,
      },
    },
  });
  try {
    await fn(copies);
  } finally {
    if (original) Object.defineProperty(globalThis, "caches", original);
  }
}

Deno.test("shared: a second isolate boots and polls without reading KV", () =>
  withDataCenter(async () => {
    // Over one chunk, with a surrogate pair at every possible cut.
    const big = JSON.stringify({ home: { t: `x${"😀".repeat(200_000)}é` } });
    const kv = memoryKV({
      [`decofile:${ID}`]: big,
      [`index:revision:${ID}`]: revisionOf(big),
      [`index:redirects:${ID}`]: "[]",
    });
    let t = 0;
    const isolate = () =>
      kvDecofileProvider({
        kv,
        deploymentId: ID,
        fallback: embedded,
        owner: OWNER,
        now: () => t,
      });
    const visit = async (provider: ReturnType<typeof isolate>) => {
      const state = await request(() => provider.state());
      await request(() => provider.exactRedirect!("/p"));
      return state;
    };
    const first = isolate();
    await visit(first);
    assertEquals(kv.reads, [
      `index:revision:${ID}`,
      `decofile:${ID}`,
      `index:redirects:${ID}`,
    ]);
    const second = isolate();
    assertEquals(await visit(second), JSON.parse(big));
    assertEquals(second.kvRevision(), revisionOf(big));
    assertEquals(kv.reads.length, 3);

    // A publish: one isolate downloads it, the other takes its copy.
    kv.data.set(`decofile:${ID}`, V2);
    kv.data.set(`index:revision:${ID}`, revisionOf(V2));
    t = KV_READ_INTERVAL_MS;
    await visit(first);
    await visit(second);
    assertEquals(await visit(first), JSON.parse(V2));
    assertEquals(await visit(second), JSON.parse(V2));
    assertEquals(
      kv.reads.filter((k) => k === `decofile:${ID}`).length,
      2,
      "one per revision",
    );
  }));

Deno.test("shared: a late copy of the revision never brings the old content back", () =>
  withDataCenter(async (copies) => {
    const kv = memoryKV({
      [`decofile:${ID}`]: V1,
      [`index:revision:${ID}`]: revisionOf(V1),
    });
    let t = 0;
    const provider = kvDecofileProvider({
      kv,
      deploymentId: ID,
      fallback: embedded,
      owner: OWNER,
      now: () => t,
    });
    let changes = 0;
    provider.onChange(() => {
      changes++;
    });
    await request(() => provider.state());
    const old = new Map(copies);

    const V3 = JSON.stringify({ home: { v: 3 } });
    for (const content of [V2, V3]) {
      kv.data.set(`decofile:${ID}`, content);
      kv.data.set(`index:revision:${ID}`, revisionOf(content));
      t += KV_READ_INTERVAL_MS;
      await request(() => provider.state());
      assertEquals(provider.kvRevision(), revisionOf(content));
    }

    // Another isolate, which had asked KV before both publishes, writes late.
    for (const [key, res] of old) {
      const headers = new Headers(res.headers);
      if (headers.has("x-deco-read-at")) {
        headers.set("x-deco-read-at", String(t));
      }
      copies.set(key, new Response(await res.clone().text(), { headers }));
    }
    t += POLL_INTERVAL_MS;
    await request(() => provider.state());
    assertEquals(provider.kvRevision(), revisionOf(V3));
    assertEquals(changes, 2);

    // A real rollback still goes through.
    kv.data.set(`decofile:${ID}`, V1);
    kv.data.set(`index:revision:${ID}`, revisionOf(V1));
    t += KV_READ_INTERVAL_MS;
    await request(() => provider.state());
    assertEquals(provider.kvRevision(), revisionOf(V1));
  }));

Deno.test("shared: a revision KV contradicted is not taken from a copy later", () =>
  withDataCenter(async (copies) => {
    const V3 = JSON.stringify({ home: { v: 3 } });
    const kv = memoryKV({
      [`decofile:${ID}`]: V2,
      [`index:revision:${ID}`]: revisionOf(V2),
    });
    let t = 0;
    const isolate = () =>
      kvDecofileProvider({
        kv,
        deploymentId: ID,
        fallback: embedded,
        owner: OWNER,
        now: () => t,
      });
    await request(() => isolate().state()); // leaves a copy of V2
    const v2 = new Map(copies);

    // This isolate is on V1 when the index still says V2 but KV holds V3.
    copies.clear();
    kv.data.set(`decofile:${ID}`, V1);
    kv.data.set(`index:revision:${ID}`, revisionOf(V1));
    const provider = isolate();
    await request(() => provider.state());
    kv.data.set(`decofile:${ID}`, V3);
    kv.data.set(`index:revision:${ID}`, revisionOf(V2));
    t = KV_READ_INTERVAL_MS;
    await request(() => provider.state());
    assertEquals(provider.kvRevision(), revisionOf(V3));

    for (const [key, res] of v2) if (!copies.has(key)) copies.set(key, res);
    t += KV_READ_INTERVAL_MS;
    await request(() => provider.state());
    assertEquals(provider.kvRevision(), revisionOf(V3));
  }));

Deno.test("shared: another secret, or a truncated copy, is a miss", () =>
  withDataCenter(async (copies) => {
    const kv = memoryKV({
      [`decofile:${ID}`]: V1,
      [`index:revision:${ID}`]: revisionOf(V1),
    });
    const boot = async (secret: string) => {
      kv.reads.length = 0;
      const provider = kvDecofileProvider({
        kv,
        deploymentId: ID,
        fallback: embedded,
        owner: { site: "store", secret },
        now: () => 0,
      });
      assertEquals(await request(() => provider.state()), { home: { v: 1 } });
      return kv.reads.length;
    };
    assertEquals(await boot("s"), 2);
    assertEquals(await boot("s"), 0);
    assertEquals(await boot("other"), 2);
    for (const [key, res] of copies) {
      if (res.headers.get("content-type") === "application/json") {
        copies.set(key, new Response("{}"));
      }
    }
    assertEquals(await boot("s"), 1);
  }));

Deno.test("shared: a Cache API that fails or hangs never stops a boot", async () => {
  const kv = memoryKV({
    [`decofile:${ID}`]: V1,
    [`index:revision:${ID}`]: revisionOf(V1),
  });
  const fail = () => {
    throw new Error("no cache here");
  };
  const hang = () => new Promise<never>(() => {});
  for (const match of [fail, hang]) {
    await withDataCenter(async () => {
      const provider = kvDecofileProvider({
        kv,
        deploymentId: ID,
        fallback: embedded,
        owner: OWNER,
      });
      assertEquals(await request(() => provider.state()), { home: { v: 1 } });
    }, { match, put: fail });
  }
});
