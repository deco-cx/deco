import { assertEquals, assertRejects } from "@std/assert";
import { assertSpyCalls, spy } from "@std/testing/mock";
import { genHints } from "../../engine/core/hints.ts";
import {
  type BaseContext,
  resolve,
  type ResolverMap,
} from "../../engine/core/resolver.ts";
import { ReleaseResolver } from "../../engine/core/mod.ts";
import { fromEndpoint, fromJSON } from "../../engine/decofile/fetcher.ts";
import defaults from "../manifest/fresh.ts";
import { RequestContext } from "../../deco.ts";
import { HttpError } from "../errors.ts";
import { payloadForFunc } from "../../utils/invoke.server.ts";
import {
  batchInvoke,
  invoke,
  payloadToResolvable,
} from "../../runtime/features/invoke.ts";

Deno.test(".with({ release }) does not inherit stale resolve hints", async () => {
  // Hints are cached by resolveType (block id) and derived from the release's
  // resolvables. Fast Preview binds a request-scoped draft via
  // `resolver.with({ release: draftProvider })`. If `.with` inherits the base
  // resolver's hints, a block whose SHAPE changed between the published release
  // and the draft (same id, different content) resolves against the stale shape
  // and silently drops everything the old hints don't cover — the exact failure
  // that blanked a page whose `sections` went from a plain array (published) to
  // a `multivariate` flag (draft).
  const resolvers = {
    passthrough: (props: unknown) => props,
  } as unknown as ResolverMap;

  // Published: block "page" has a plain `content` (no nested resolvable).
  const published = fromJSON({
    page: { __resolveType: "passthrough", content: "plain" },
  });
  // Draft: SAME id "page", but `content` is now a nested resolvable — the draft
  // needs a hint at `content` that the published shape never produced.
  const draft = fromJSON({
    page: { __resolveType: "passthrough", content: { __resolveType: "inner" } },
    inner: { __resolveType: "passthrough", value: "from-draft" },
  });

  const base = new ReleaseResolver<BaseContext>({
    release: published,
    resolvers,
  });

  // Resolve against the published release first — this populates (poisons) the
  // base resolver's hint cache for "page" with the plain-content shape.
  assertEquals(await base.resolve<{ content: unknown }>("page", {}), {
    content: "plain",
  });

  // Swap the release for the draft, as Fast Preview does.
  const drafted = base.with({ release: draft });
  assertEquals(await drafted.resolve<{ content: unknown }>("page", {}), {
    content: { value: "from-draft" },
  });
});

Deno.test(".with({ release }) does not inherit once-per-release results", async () => {
  // `website/loaders/pages.ts` builds the route table under `runOnce`. If a
  // draft-bound resolver inherits the published release's memo, a page that
  // exists only in the draft never gets a route and the request falls through
  // to the catch-all (e.g. the PLP's not-found page).
  const page = Object.assign((props: unknown) => props, { type: "pages" });
  const resolvers = { ...defaults, page } as unknown as ResolverMap;
  const published = fromJSON({
    "pages-home": { __resolveType: "page", path: "/" },
  });
  const draft = fromJSON({
    "pages-home": { __resolveType: "page", path: "/" },
    "pages-new": { __resolveType: "page", path: "/new" },
  });
  const selectPages = { type: "pages", __resolveType: "blockSelector" };

  const base = new ReleaseResolver<BaseContext>({
    release: published,
    resolvers,
  });
  assertEquals(Object.keys(await base.resolve(selectPages, {})), [
    "pages-home",
  ]);

  const drafted = base.with({ release: draft });
  assertEquals(Object.keys(await drafted.resolve(selectPages, {})).sort(), [
    "pages-home",
    "pages-new",
  ]);
  // The published resolver keeps its own memo.
  assertEquals(Object.keys(await base.resolve(selectPages, {})), [
    "pages-home",
  ]);
});

Deno.test("external invoke only runs loaders and actions", async () => {
  const loader = Object.assign(() => ({ ok: true }), { type: "loaders" });
  const app = Object.assign(() => ({ apiKey: "secret" }), { type: "apps" });
  const resolvers = {
    ...defaults,
    "site/loaders/x.ts": loader,
    "site/apps/site.ts": app,
  } as unknown as ResolverMap;
  const release = fromJSON({
    site: { __resolveType: "site/apps/site.ts" },
    "Saved Loader": { __resolveType: "site/loaders/x.ts" },
    // a saved block shadowing a loader path resolves to the app, not the loader
    "site/loaders/y.ts": { __resolveType: "site/apps/site.ts" },
  });
  const resolver = new ReleaseResolver<BaseContext>({ release, resolvers });
  // what the HTTP routes resolve (path key, and a nested batch entry)
  const http = (key: string) =>
    resolver.resolve<unknown>(
      payloadToResolvable({ nested: { key, props: {} } } as never),
      {},
    );

  assertEquals(await http("site/loaders/x.ts"), {
    nested: { ok: true },
  });
  assertEquals(await http("Saved Loader"), { nested: { ok: true } });
  for (
    const key of ["site", "state", "resolvables", "site/loaders/y.ts", "nope"]
  ) {
    const err = await assertRejects(() => http(key), HttpError);
    assertEquals(err.status, 404, key);
  }
  // server-side ctx.invoke keeps full access
  assertEquals(
    await resolver.resolve<unknown>(
      payloadForFunc({ key: "site", props: {} } as never),
      {},
    ),
    { apiKey: "secret" },
  );
});

Deno.test("external invoke refuses blocks nested in its props", async () => {
  // The engine resolves invoke props before the invoked loader runs, so a
  // section named there would run with the caller's props.
  const ran: string[] = [];
  const loader = Object.assign((props: unknown) => props, { type: "loaders" });
  const section = Object.assign(() => {
    ran.push("section");
    return {};
  }, { type: "sections" });
  const resolvers = {
    ...defaults,
    "site/loaders/x.ts": loader,
    "site/sections/S.tsx": section,
  } as unknown as ResolverMap;
  const release = fromJSON({
    "Saved Loader": { __resolveType: "site/loaders/x.ts" },
    "Saved Section": { __resolveType: "site/sections/S.tsx" },
  });
  const resolver = new ReleaseResolver<BaseContext>({ release, resolvers });
  const state = { resolve: resolver.resolverFor({}) } as never;
  const http = (key: string, props: unknown) =>
    invoke(key as never, props as never, [], state);

  assertEquals(
    await http("site/loaders/x.ts", {
      a: { __resolveType: "resolved", data: 1 },
      b: { __resolveType: "Saved Loader" },
    }),
    { a: 1, b: {} },
  );

  const nested = [
    { __resolveType: "site/sections/S.tsx" },
    { __resolveType: "Saved Section" },
    { __resolveType: ["site/sections/S.tsx"] },
    { __resolveType: "invoke", block: "site/sections/S.tsx", props: {} },
    { __resolveType: "preview", block: "site/sections/S.tsx", props: {} },
    { __resolveType: "resolvables" },
  ];
  for (const p of nested) {
    const label = JSON.stringify(p);
    const err = await assertRejects(
      () => http("site/loaders/x.ts", { deep: [{ p }] }),
      HttpError,
      undefined,
      label,
    );
    assertEquals(err.status, 404, label);
    const batchErr = await assertRejects(
      () =>
        batchInvoke(
          { one: { key: "site/loaders/x.ts", props: { p } } } as never,
          state,
        ),
      HttpError,
      undefined,
      label,
    );
    assertEquals(batchErr.status, 404, label);
  }
  assertEquals(ran, []);

  // server-side ctx.invoke is not an HTTP payload: unchanged
  await resolver.resolve(
    payloadForFunc({
      key: "site/loaders/x.ts",
      props: { p: { __resolveType: "site/sections/S.tsx" } },
    } as never),
    {},
  );
  assertEquals(ran, ["section"]);
});

Deno.test("dispose() unsubscribes the resolver from its release", () => {
  // `installApps` rebuilds the resolver on every decofile change:
  //   currentResolver = currentResolver.with({ resolvers, resolvables })
  // Each `new ReleaseResolver` subscribes to the SAME provider. Without
  // disposing the superseded resolver, its subscription keeps it — and its
  // whole resolvables/resolvers/resolveHints graph — reachable from the
  // provider's listener list forever, so every publish permanently retains one
  // more resolver. This test pins the subscription count instead of the bytes.
  const listeners = new Set<() => unknown>();
  const release = {
    state: () => Promise.resolve({}),
    revision: () => Promise.resolve("1"),
    onChange: (cb: () => unknown) => {
      listeners.add(cb);
      return { [Symbol.dispose]: () => listeners.delete(cb) };
    },
    // deno-lint-ignore no-explicit-any
  } as any;

  const base = new ReleaseResolver<BaseContext>({ release, resolvers: {} });
  assertEquals(listeners.size, 1);

  // Simulate repeated app installs, disposing each superseded resolver.
  let current = base;
  for (let i = 0; i < 25; i++) {
    const superseded = current as unknown as { dispose?: () => void };
    current = current.with({ resolvers: {} });
    // Cast keeps this test meaningful without the fix: `dispose` is simply
    // absent, the subscriptions pile up and the assertion below reports the
    // real leak (one per rebuild) instead of failing to type-check.
    superseded.dispose?.();
  }
  assertEquals(
    listeners.size,
    1,
    "each publish must leave exactly one live subscription, not accumulate one per rebuild",
  );

  // Disposing is idempotent and actually detaches.
  const last = current as unknown as { dispose?: () => void };
  last.dispose?.();
  last.dispose?.();
  assertEquals(listeners.size, 0);
});

Deno.test("dispose() unsubscribes through an endpoint-backed provider", async () => {
  // The fake release above implements `onChange` correctly. `fromEndpoint` —
  // which every real deployment goes through, since `getProvider` wraps
  // `folder://`, `file://`, `deconfig://` and `http(s)://` in it — used to
  // discard the inner Disposable and hand back a no-op one, so `dispose()`
  // unsubscribed nothing in production while the test above stayed green.
  // Count live subscriptions through the real provider instead of a stand-in.
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () => new Response(JSON.stringify({})),
  );
  // Each live subscription dispatches exactly one `deco:hmr` per notify, so the
  // event count is the subscription count.
  let hmr = 0;
  const countHmr = () => hmr++;
  addEventListener("deco:hmr", countHmr);
  try {
    const release = fromEndpoint(
      `http://localhost:${server.addr.port}/decofile.json`,
    );
    await release.state();

    let current = new ReleaseResolver<BaseContext>({ release, resolvers: {} });
    for (let i = 0; i < 25; i++) {
      const superseded = current;
      current = current.with({ resolvers: {} });
      superseded.dispose();
    }
    await release.notify?.();
    assertEquals(
      hmr,
      1,
      "each publish must leave exactly one live subscription on the endpoint-backed provider",
    );

    // Disposal that lands before the provider promise settles must still
    // prevent the subscription from ever being registered.
    hmr = 0;
    current.dispose();
    current.dispose();
    await release.notify?.();
    assertEquals(hmr, 0, "dispose() must detach the last resolver too");
  } finally {
    removeEventListener("deco:hmr", countHmr);
    await server.shutdown();
  }
});

Deno.test("resolve", async (t) => {
  const context: BaseContext = {
    revision: "",
    resolveChain: [],
    resolveId: "1",
    resolverId: "unknown",
    resolvables: {},
    resolvers: {},
    resolveHints: {},
    memo: {},
    runOnce: (_key, f) => f(),
    resolve: <T>(data: unknown) => {
      return data as T;
    },
  };
  await t.step(
    "dangling reference should be thrown when resolver is missing",
    async () => {
      await assertRejects(
        () =>
          resolve(
            {
              __resolveType: "not_found_resolver",
            },
            context,
          ),
        "Dangling reference of: not_found_resolver",
      );
    },
  );
  await t.step(
    "resolve should not change the original data",
    async () => {
      const identityResolver = (parent: unknown): unknown => {
        return Promise.resolve(parent);
      };
      const resolverMap = {
        ...defaults,
        resolve: (data: unknown) => context.resolve(data),
        identityResolver,
      };
      const resolvableMap = {
        shouldNotBeChanged: {
          bar: 10,
          foo: {
            barNested: {
              fooNested: 10,
            },
            __resolveType: identityResolver.name,
          },
          __resolveType: identityResolver.name,
        },
      };
      const clone = structuredClone(resolvableMap);
      const resolvable = {
        __resolveType: "shouldNotBeChanged",
      };
      const result = await resolve<typeof resolvable>(
        resolvable,
        {
          ...context,
          resolvers: resolverMap as unknown as ResolverMap,
          resolvables: resolvableMap,
        },
      );
      assertEquals(clone, resolvableMap);
      assertEquals({
        bar: 10,
        foo: {
          barNested: {
            fooNested: 10,
          },
        },
      } as unknown, result);
    },
  );
  await t.step(
    "resolved data should not be nested resolved",
    async () => {
      const shouldNotBeCalledResolver = (parent: unknown): unknown => {
        return Promise.resolve(parent);
      };
      const resolverMap = {
        ...defaults,
        resolve: (data: unknown) => context.resolve(data),
        shouldNotBeCalledResolver: spy(shouldNotBeCalledResolver),
      };
      const nestedResolvable = {
        props: {
          bar: 10,
        },
        __resolveType: shouldNotBeCalledResolver.name,
      };
      const result = await resolve<typeof nestedResolvable>(
        {
          data: nestedResolvable,
          __resolveType: "resolved",
        },
        { ...context, resolvers: resolverMap as unknown as ResolverMap },
      );
      assertEquals(result, nestedResolvable);
      assertSpyCalls(resolverMap.shouldNotBeCalledResolver, 0);
    },
  );

  await t.step("resolving a nested array", async () => {
    type TestType = {
      foo: string;
      bar: number;
    };
    const resolverMap = {
      resolve: (data: unknown) => context.resolve(data),
      testResolver: (parent: TestType): TestType => {
        return {
          ...parent,
          bar: parent.bar + 1,
        };
      },
    };
    const result = await resolve<{ values: TestType[] }>(
      {
        values: [
          {
            foo: "hello",
            bar: 1,
            __resolveType: "testResolver",
          },
          {
            foo: "hello",
            bar: 1,
            __resolveType: "testResolver",
          },
        ],
        __resolveType: "resolve",
      },
      { ...context, resolvers: resolverMap },
    );
    assertEquals(result, {
      values: [
        { foo: "hello", bar: 2 },
        { foo: "hello", bar: 2 },
      ],
    });
  });

  await t.step(
    "drops hidden array items (resolver -> undefined) but keeps null",
    async () => {
      // A hidden array item is a multivariate flag gated by a `never` matcher;
      // flag.ts returns `undefined` when no variant matched. Such items must be
      // dropped from the array, not left as holes (which serialize to `null`
      // and render as empty cards). A resolver returning `null` is a legitimate
      // value and is kept.
      const resolverMap = {
        resolve: (data: unknown) => context.resolve(data),
        hiddenFlag: (): unknown => undefined,
        nullFlag: (): unknown => null,
        keep: (p: { label: string }) => p,
      };
      const result = await resolve<{ items: unknown[] }>(
        {
          items: [
            { label: "A", __resolveType: "keep" },
            { __resolveType: "hiddenFlag" },
            { label: "B", __resolveType: "keep" },
            { __resolveType: "nullFlag" },
            { __resolveType: "hiddenFlag" },
          ],
          __resolveType: "resolve",
        },
        { ...context, resolvers: resolverMap as unknown as ResolverMap },
      );
      assertEquals(result, {
        items: [{ label: "A" }, { label: "B" }, null],
      });
    },
  );

  await t.step(
    "an array where every item is hidden becomes empty (not a hole array)",
    async () => {
      const resolverMap = {
        resolve: (data: unknown) => context.resolve(data),
        hiddenFlag: (): unknown => undefined,
      };
      const result = await resolve<{ items: unknown[] }>(
        {
          items: [
            { __resolveType: "hiddenFlag" },
            { __resolveType: "hiddenFlag" },
          ],
          __resolveType: "resolve",
        },
        { ...context, resolvers: resolverMap as unknown as ResolverMap },
      );
      assertEquals(result, { items: [] });
    },
  );

  await t.step(
    "hidden items are dropped at every array depth (nested arrays)",
    async () => {
      // The fix relies on the filter firing at each array level via recursion,
      // and on ordering being preserved when the first element is dropped.
      const resolverMap = {
        resolve: (data: unknown) => context.resolve(data),
        hiddenFlag: (): unknown => undefined,
        keep: (p: { label: string }) => p,
      };
      const result = await resolve<{ groups: unknown[][] }>(
        {
          groups: [
            [
              { __resolveType: "hiddenFlag" },
              { label: "A", __resolveType: "keep" },
            ],
            [{ __resolveType: "hiddenFlag" }],
          ],
          __resolveType: "resolve",
        },
        { ...context, resolvers: resolverMap as unknown as ResolverMap },
      );
      assertEquals(result, { groups: [[{ label: "A" }], []] });
    },
  );

  await t.step("resolves object with no resolvable fields", async () => {
    type TestType = {
      foo: string;
      bar: number;
    };
    const resolverMap = {
      testResolver: (parent: TestType): TestType => {
        return {
          ...parent,
          bar: parent.bar + 1,
        };
      },
    };
    const result = await resolve<TestType>(
      {
        foo: "hello",
        bar: 1,
        __resolveType: "testResolver",
      },
      { ...context, resolvers: resolverMap },
    );
    assertEquals(result, { foo: "hello", bar: 2 });
  });

  await t.step("resolve referencing a resolvable", async () => {
    type TestType = {
      foo: string;
      bar: {
        value: number;
      };
    };
    type TestTypeParent = {
      foo: string;
      bar: number;
    };
    const resolverMap = {
      testResolver2: (parent: TestType): TestType => {
        return parent;
      },
      testResolver: (parent: TestTypeParent): TestType => {
        return {
          ...parent,
          bar: {
            value: parent.bar,
          },
        };
      },
    };
    const resolvableMap = {
      key: {
        foo: "hello",
        bar: 10,
        __resolveType: "testResolver",
      },
    };

    const result = await resolve<
      TestType,
      BaseContext
    >(
      {
        __resolveType: "key",
      },
      {
        ...context,
        resolvers: resolverMap,
        resolvables: resolvableMap,
        resolveHints: genHints(resolvableMap),
      },
    );
    assertEquals(result, { foo: "hello", bar: { value: 10 } });
  });

  await t.step("resolve object with nested resolvable properties", async () => {
    type TestType = {
      foo: string;
      bar: {
        value: number;
      };
    };
    type TestTypeParent = {
      foo: string;
      bar: number;
    };
    const resolverMap = {
      testResolver: (parent: TestTypeParent): TestType => {
        return {
          ...parent,
          bar: {
            value: parent.bar,
          },
        };
      },
    };
    const result = await resolve<
      TestType,
      BaseContext
    >(
      {
        foo: "hello",
        bar: 10,
        __resolveType: "testResolver",
      },
      { ...context, resolvers: resolverMap },
    );
    assertEquals(result, { foo: "hello", bar: { value: 10 } });
  });
});

Deno.test("aborted reads must not poison the shared memo", async (t) => {
  // A loader-like resolver that fails when the active RequestContext signal is
  // aborted (mirrors `blocks/loader.ts` calling `signal.throwIfAborted()`) and
  // otherwise returns its resolved props unchanged.
  const flakyLoader = (props: unknown): unknown => {
    RequestContext?.signal?.throwIfAborted();
    return props;
  };

  const makeContext = (): BaseContext => ({
    revision: "",
    resolveChain: [],
    resolveId: "1",
    resolverId: "unknown",
    // A shared *named* block (top-level decofile key): resolution is memoized
    // by key in `context.memo`, so every reference shares one promise.
    resolvables: {
      SharedBlock: { __resolveType: "flakyLoader", title: "hello" },
    },
    resolvers: { ...defaults, flakyLoader } as unknown as ResolverMap,
    resolveHints: {},
    memo: {},
    runOnce: (_key, f) => f(),
    resolve: <T>(data: unknown) => data as T,
  });

  const tryResolve = async (ctx: BaseContext) => {
    try {
      return await resolve<{ title: string }>("SharedBlock", ctx);
    } catch (e) {
      return `threw:${(e as Error).name}`;
    }
  };

  await t.step(
    "sequential: a live consumer re-resolves after an aborted one",
    async () => {
      const ctx = makeContext();
      const aborted = new AbortController();
      aborted.abort();

      // Consumer A resolves the shared block under an already-aborted signal
      // (as `website/sections/Rendering/Lazy.tsx` does to render a fallback).
      const a = await RequestContext.bind(
        { signal: aborted.signal },
        () => tryResolve(ctx),
      )();
      // Consumer B (the real render) has a live signal and must get the value.
      const b = await tryResolve(ctx);

      assertEquals(a, "threw:AbortError");
      assertEquals(b, { title: "hello" });
    },
  );

  await t.step(
    "concurrent: a live consumer does not inherit a co-scheduled abort",
    async () => {
      const ctx = makeContext();
      const aborted = new AbortController();
      aborted.abort();

      // A (aborted) and B (live) await the same in-flight memo promise.
      const [a, b] = await Promise.all([
        RequestContext.bind(
          { signal: aborted.signal },
          () => tryResolve(ctx),
        )(),
        tryResolve(ctx),
      ]);

      assertEquals(a, "threw:AbortError");
      assertEquals(b, { title: "hello" });
    },
  );

  await t.step(
    "an aborted caller never writes the shared memo",
    async () => {
      const ctx = makeContext();
      const aborted = new AbortController();
      aborted.abort();

      const a = await RequestContext.bind(
        { signal: aborted.signal },
        () => tryResolve(ctx),
      )();

      assertEquals(a, "threw:AbortError");
      // The doomed aborted resolution must not have populated the cache.
      assertEquals(ctx.memo["SharedBlock"], undefined);
      // ...so the real render still resolves it for real.
      assertEquals(await tryResolve(ctx), { title: "hello" });
    },
  );
});

Deno.test("resolve reuses the merged resolvables while the release state is unchanged", async () => {
  // `{ ...state, ...ownResolvables }` copies the whole decofile; `resolve` runs
  // many times per request, so the merge must only be redone when the release
  // hands back a different state object.
  const seen: unknown[] = [];
  const resolvers = {
    capture: (_props: unknown, ctx: BaseContext) => {
      seen.push(ctx.resolvables);
      return ctx.resolvables;
    },
  } as unknown as ResolverMap;
  let state: Record<string, unknown> = {
    block: { __resolveType: "capture" },
    shared: "from-release",
  };
  const release = {
    state: () => Promise.resolve(state),
    revision: () => Promise.resolve(String(Object.keys(state).length)),
    onChange: () => ({ [Symbol.dispose]: () => {} }),
  } as unknown as ConstructorParameters<typeof ReleaseResolver>[0]["release"];
  const resolver = new ReleaseResolver<BaseContext>({
    release,
    resolvers,
    resolvables: { shared: "from-app", own: "app-only" },
  });

  const first = await resolver.resolve<Record<string, unknown>>("block", {});
  await resolver.resolve("block", {});
  assertEquals(seen[0] === seen[1], true, "same state → same merged object");
  assertEquals(
    first.shared,
    "from-app",
    "own resolvables win over the release",
  );
  assertEquals(first.own, "app-only");

  state = { ...state, added: "new-block" };
  const next = await resolver.resolve<Record<string, unknown>>("block", {});
  assertEquals(seen[2] === seen[0], false, "new state → merge is redone");
  assertEquals(next.added, "new-block");
  assertEquals(next.shared, "from-app");
});
