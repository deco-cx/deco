import { assert, assertEquals } from "@std/assert";
import {
  applyDraftCookie,
  clearDraftCache,
  DEFAULT_PREVIEW_API_DOMAINS,
  draftPointerFromRequest,
  inlineDecofileFromProps,
  isDraftHostAllowed,
  isDraftPreviewEnabled,
  parseDraftPointer,
  previewApiOriginForHost,
  resolveDraftDecofile,
  resolveDraftForRequest,
  setDecoSiteHost,
  setDraftPreviewHosts,
} from "./draft.ts";

const ENV_ON = { DECO_ALLOWED_PREVIEW_HOSTS: "preview.example" };

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

// Canonical Studio decofile-API pointer prefix (authority + path, no version).
const P = "studio.decocms.com/api/fila/decofile/vm-1/main?token=tok.abc";

Deno.test("parseDraftPointer", async (t) => {
  await t.step(
    "parses <authority><path>@<version>, lowercasing authority",
    () => {
      assertEquals(
        parseDraftPointer(
          "Studio.decocms.com/api/fila/decofile/vm-1/main?token=Tok.abc@8c1d44e",
        ),
        {
          host: "studio.decocms.com",
          path: "/api/fila/decofile/vm-1/main?token=Tok.abc",
          version: "8c1d44e",
        },
      );
    },
  );

  await t.step("keeps an explicit port, incl. bare localhost", () => {
    assertEquals(parseDraftPointer("localhost:4000/api/o/decofile/m/b@v1"), {
      host: "localhost:4000",
      path: "/api/o/decofile/m/b",
      version: "v1",
    });
  });

  await t.step(
    "splits on the LAST @ — earlier @ fails, never half-reads",
    () => {
      assertEquals(parseDraftPointer("a.example/x@y/z@v1"), null);
      assertEquals(parseDraftPointer("a@b@c"), null);
    },
  );

  await t.step(
    "requires a rooted path — authority-only tokens are gone",
    () => {
      assertEquals(
        parseDraftPointer("abc.preview-studio.decocms.com@v1"),
        null,
      );
      assertEquals(parseDraftPointer("a.example@v1"), null);
    },
  );

  await t.step("rejects anything escaping the authority or path", () => {
    assertEquals(parseDraftPointer("https://evil.example/x@v1"), null);
    assertEquals(parseDraftPointer("a.example:80:80/x@v1"), null);
    assertEquals(parseDraftPointer("a.example:abc/x@v1"), null);
    assertEquals(parseDraftPointer(".leading.dot/x@v1"), null);
    assertEquals(parseDraftPointer("a.example/x#frag@v1"), null);
    assertEquals(parseDraftPointer("a.example/x y@v1"), null);
  });

  await t.step("rejects paths the URL parser would rewrite", () => {
    for (
      const p of [
        "/api/o/decofile/../ok?token=x",
        "/api/o/decofile/./v/main?token=x",
        "/api/o/decofile/%2e%2e/ok?token=x",
        "/api/o/decofile/%2E%2E/ok?token=x",
        "/api/o/decofile/.%2e/ok?token=x",
      ]
    ) {
      assertEquals(parseDraftPointer(`studio.decocms.com${p}@v1`), null, p);
    }
    // Encoded slashes in branch names are not rewritten, so they still parse.
    assertEquals(
      parseDraftPointer(
        "studio.decocms.com/api/o/decofile/v/feature%2Fx?token=t@v1",
      )?.path,
      "/api/o/decofile/v/feature%2Fx?token=t",
    );
  });

  await t.step("validates the version charset — it becomes a cache key", () => {
    assertEquals(parseDraftPointer("a.example/x@"), null);
    assertEquals(parseDraftPointer(`a.example/x@${"x".repeat(65)}`), null);
    assertEquals(parseDraftPointer("a.example/x@v 1"), null);
    assertEquals(parseDraftPointer(null), null);
  });
});

Deno.test("previewApiOriginForHost", async (t) => {
  await t.step("admits authorities under the default deco domains", () => {
    assertEquals(
      previewApiOriginForHost("studio.decocms.com", {}),
      "https://studio.decocms.com",
    );
    assertEquals(
      previewApiOriginForHost("abc.preview-studio.decocms.com", {}),
      "https://abc.preview-studio.decocms.com",
    );
    assertEquals(
      previewApiOriginForHost("localhost:4000", {}),
      "http://localhost:4000",
    );
    assertEquals(
      previewApiOriginForHost("local.studio.decocms.com:4420", {}),
      "https://local.studio.decocms.com:4420",
    );
    assertEquals(
      previewApiOriginForHost("abc.localhost:60534", {}),
      "http://abc.localhost:60534",
    );
  });

  await t.step("rejects hosts outside the domains", () => {
    assertEquals(previewApiOriginForHost("evil.example", {}), null);
    assertEquals(previewApiOriginForHost("evil-decocms.com", {}), null);
    assertEquals(previewApiOriginForHost("decocms.com", {}), null);
  });

  await t.step("allows an explicit port only for local entries", () => {
    assertEquals(previewApiOriginForHost("studio.decocms.com:8500", {}), null);
    assertEquals(
      previewApiOriginForHost("abc.preview-studio.decocms.com:8500", {}),
      null,
    );
  });

  await t.step("honours a configured override instead of the defaults", () => {
    const env = { DECO_PREVIEW_API_DOMAINS: ".staging.example" };
    assertEquals(
      previewApiOriginForHost("abc.staging.example", env),
      "https://abc.staging.example",
    );
    assertEquals(previewApiOriginForHost("studio.decocms.com", env), null);
  });
});

Deno.test("gating", async (t) => {
  await t.step("on by default (local dev), and with a configured host", () => {
    // Local dev hosts are always allowed, so the feature reads as enabled even
    // with no config; a configured host obviously enables it too.
    assertEquals(isDraftPreviewEnabled(ENV_ON), true);
    assertEquals(isDraftPreviewEnabled({}), true);
  });

  await t.step("matches non-local request hosts verbatim, port + case", () => {
    const env = { DECO_ALLOWED_PREVIEW_HOSTS: "fila.vtex.app, localhost:3100" };
    assertEquals(isDraftHostAllowed("FILA.VTEX.APP", env), true);
    assertEquals(isDraftHostAllowed("localhost:3100", env), true);
    assertEquals(isDraftHostAllowed("fila.com.br", env), false);
    // The port is part of the exact match for a configured host.
    assertEquals(isDraftHostAllowed("fila.vtex.app:80", env), false);
    assertEquals(isDraftHostAllowed(null, env), false);
    // A non-local host is inert without config.
    assertEquals(isDraftHostAllowed("fila.vtex.app", {}), false);
  });

  await t.step("local dev hosts are always allowed, with any port", () => {
    // No config, no site name: a dev server still previews out of the box.
    assertEquals(isDraftHostAllowed("localhost", {}), true);
    assertEquals(isDraftHostAllowed("localhost:8000", {}), true);
    assertEquals(isDraftHostAllowed("127.0.0.1:3000", {}), true);
    assertEquals(isDraftHostAllowed("my-site.localhost:5173", {}), true);
    // IPv6 loopback: bracketed with/without a port, and the bare portless form.
    assertEquals(isDraftHostAllowed("[::1]:8000", {}), true);
    assertEquals(isDraftHostAllowed("[::1]", {}), true);
    assertEquals(isDraftHostAllowed("::1", {}), true);
    // Not actually loopback — must not be treated as local.
    assertEquals(isDraftHostAllowed("localhost.evil.example", {}), false);
    assertEquals(isDraftHostAllowed("notlocalhost", {}), false);
    assertEquals(isDraftHostAllowed("[::2]:8000", {}), false);
  });

  await t.step("the kill switch disables local too", () => {
    const env = { DECO_ALLOWED_PREVIEW_HOSTS: "none" };
    assertEquals(isDraftPreviewEnabled(env), false);
    assertEquals(isDraftHostAllowed("localhost:8000", env), false);
  });
});

Deno.test("resolveDraftDecofile", async (t) => {
  await t.step("fetches the token's path on its validated origin", async () => {
    clearDraftCache();
    const calls: string[] = [];
    const blocks = await resolveDraftDecofile({
      pointer: `${P}@v1`,
      env: ENV_ON,
      fetchImpl: ((url: string) => {
        calls.push(String(url));
        return Promise.resolve(
          jsonResponse({ "pages-home": { title: "draft" } }),
        );
      }) as unknown as typeof fetch,
    });
    assertEquals(blocks, { "pages-home": { title: "draft" } });
    assertEquals(calls, [
      "https://studio.decocms.com/api/fila/decofile/vm-1/main?token=tok.abc&v=v1",
    ]);
  });

  await t.step("is inert under the kill switch — no fetch", async () => {
    // resolveDraftDecofile is origin-gated (the request-host gate lives in
    // resolveDraftForRequest), so the "inert / no network" case at this level is
    // the kill switch, which disables preview entirely — local included.
    clearDraftCache();
    let called = false;
    const blocks = await resolveDraftDecofile({
      pointer: `${P}@v1`,
      env: { DECO_ALLOWED_PREVIEW_HOSTS: "none" },
      fetchImpl: (() => {
        called = true;
        return Promise.resolve(jsonResponse({}));
      }) as unknown as typeof fetch,
    });
    assertEquals(blocks, null);
    assertEquals(called, false);
  });

  await t.step("origin validation runs before the cache", async () => {
    clearDraftCache();
    let called = false;
    const fetchImpl = (() => {
      called = true;
      return Promise.resolve(jsonResponse({}));
    }) as unknown as typeof fetch;
    assertEquals(
      await resolveDraftDecofile({
        pointer: "abc.evil.example/x@v1",
        env: ENV_ON,
        fetchImpl,
      }),
      null,
    );
    assertEquals(called, false);
    await resolveDraftDecofile({ pointer: `${P}@vX`, env: ENV_ON, fetchImpl });
    assertEquals(called, true);
    assertEquals(
      await resolveDraftDecofile({
        pointer: "abc.evil.example/x@vX",
        env: ENV_ON,
        fetchImpl,
      }),
      null,
    );
  });

  await t.step("caches by version — one fetch per version", async () => {
    clearDraftCache();
    let fetches = 0;
    const fetchImpl = (() => {
      fetches++;
      return Promise.resolve(jsonResponse({ n: fetches }));
    }) as unknown as typeof fetch;
    const a = await resolveDraftDecofile({
      pointer: `${P}@v1`,
      env: ENV_ON,
      fetchImpl,
    });
    const b = await resolveDraftDecofile({
      pointer: `${P}@v1`,
      env: ENV_ON,
      fetchImpl,
    });
    assertEquals(fetches, 1);
    assert(b === a);
    await resolveDraftDecofile({ pointer: `${P}@v2`, env: ENV_ON, fetchImpl });
    assertEquals(fetches, 2);
  });

  await t.step(
    "does not collide two sources sharing a version label",
    async () => {
      clearDraftCache();
      const bodies: Record<string, unknown> = {
        "studio.decocms.com/api/a/decofile/vm/main": { src: "a" },
        "studio.decocms.com/api/b/decofile/vm/main": { src: "b" },
      };
      const fetchImpl = ((url: string) => {
        const u = new URL(String(url));
        return Promise.resolve(jsonResponse(bodies[`${u.host}${u.pathname}`]));
      }) as unknown as typeof fetch;
      const a = await resolveDraftDecofile({
        pointer: "studio.decocms.com/api/a/decofile/vm/main?token=t@v1",
        env: ENV_ON,
        fetchImpl,
      });
      const b = await resolveDraftDecofile({
        pointer: "studio.decocms.com/api/b/decofile/vm/main?token=t@v1",
        env: ENV_ON,
        fetchImpl,
      });
      // Same version label "v1", different path → must NOT serve a's cache for b.
      assertEquals(a, { src: "a" });
      assertEquals(b, { src: "b" });
    },
  );

  await t.step("bounds the cache (cap 3)", async () => {
    clearDraftCache();
    let fetches = 0;
    const fetchImpl = (() => {
      fetches++;
      return Promise.resolve(jsonResponse({ n: fetches }));
    }) as unknown as typeof fetch;
    for (const v of ["v1", "v2", "v3", "v4"]) {
      await resolveDraftDecofile({
        pointer: `${P}@${v}`,
        env: ENV_ON,
        fetchImpl,
      });
    }
    assertEquals(fetches, 4);
    await resolveDraftDecofile({ pointer: `${P}@v1`, env: ENV_ON, fetchImpl });
    assertEquals(fetches, 5); // v1 evicted — re-fetch, never stale
    await resolveDraftDecofile({ pointer: `${P}@v4`, env: ENV_ON, fetchImpl });
    assertEquals(fetches, 5); // v4 resident
  });

  await t.step(
    "degrades to published on unreachable / non-2xx / bad json",
    async () => {
      for (
        const fetchImpl of [
          () => Promise.reject(new Error("ECONNREFUSED")),
          () => Promise.resolve(new Response("nope", { status: 404 })),
          () =>
            Promise.resolve(
              new Response("<html>not json</html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              }),
            ),
        ]
      ) {
        clearDraftCache();
        assertEquals(
          await resolveDraftDecofile({
            pointer: `${P}@v1`,
            env: ENV_ON,
            fetchImpl: fetchImpl as unknown as typeof fetch,
          }),
          null,
        );
      }
    },
  );

  await t.step("resolves only a Studio draft grant", async () => {
    let called = false;
    const fetchImpl = (() => {
      called = true;
      return Promise.resolve(jsonResponse({}));
    }) as unknown as typeof fetch;
    // 2xx sources that prove no grant: loopback, a non-API Studio path, a
    // sandbox host under `.decocms.com`, a Studio path without a token
    for (
      const pointer of [
        "127.0.0.1:8000/.decofile@x",
        "localhost:8000/api/o/decofile/m/b?token=t@x",
        "studio.decocms.com/.well-known/openid-configuration@x",
        "h.preview.decocms.com/api/o/decofile/m/b?token=t@x",
        "studio.decocms.com/api/o/decofile/m/b@x",
      ]
    ) {
      clearDraftCache();
      assertEquals(
        await resolveDraftDecofile({ pointer, env: ENV_ON, fetchImpl }),
        null,
        pointer,
      );
    }
    assertEquals(called, false);
    // a local Studio API counts on a local dev runtime only
    assertEquals(
      await resolveDraftDecofile({
        pointer: "localhost:8000/api/o/decofile/m/b?token=t@x",
        env: ENV_ON,
        fetchImpl,
        allowLocalApi: true,
      }),
      {},
    );
  });

  await t.step("a named site needs Studio to confirm it", async () => {
    setDecoSiteHost("acme");
    try {
      const urls: string[] = [];
      const answer = (site?: string) =>
        ((url: string) => {
          urls.push(String(url));
          return Promise.resolve(
            jsonResponse(
              { "site/x": 1 },
              site === undefined ? undefined : {
                headers: { "x-deco-draft-site": site },
              },
            ),
          );
        }) as unknown as typeof fetch;
      // a Studio that does not confirm, or names another site → published
      for (const site of [undefined, "other", ""]) {
        clearDraftCache();
        assertEquals(
          await resolveDraftDecofile({
            pointer: `${P}@v1`,
            env: ENV_ON,
            fetchImpl: answer(site),
          }),
          null,
          String(site),
        );
      }
      clearDraftCache();
      assertEquals(
        await resolveDraftDecofile({
          pointer: `${P}@v1`,
          env: ENV_ON,
          fetchImpl: answer("acme"),
        }),
        { "site/x": 1 },
      );
      assert(urls.every((u) => new URL(u).searchParams.get("site") === "acme"));
    } finally {
      setDecoSiteHost(null);
      clearDraftCache();
    }
  });
});

Deno.test("DEFAULT_PREVIEW_API_DOMAINS is pinned", () => {
  assertEquals(DEFAULT_PREVIEW_API_DOMAINS, [
    "local.studio.decocms.com",
    "localhost",
    "127.0.0.1",
    ".localhost",
    ".decocms.com",
  ]);
});

Deno.test("site-block preview hosts", async (t) => {
  await t.step("enables the feature from the site block alone", () => {
    setDraftPreviewHosts(["fila.vtex.app", "LOCALHOST:3100", 42, "  "]);
    try {
      assertEquals(isDraftPreviewEnabled({}), true);
      assertEquals(isDraftHostAllowed("fila.vtex.app", {}), true);
      assertEquals(isDraftHostAllowed("localhost:3100", {}), true);
      assertEquals(isDraftHostAllowed("evil.example", {}), false);
    } finally {
      setDraftPreviewHosts([]);
    }
  });

  await t.step("env REPLACES the block hosts when set", () => {
    setDraftPreviewHosts(["fila.vtex.app"]);
    try {
      const env = { DECO_ALLOWED_PREVIEW_HOSTS: "other.example" };
      assertEquals(isDraftHostAllowed("other.example", env), true);
      assertEquals(isDraftHostAllowed("fila.vtex.app", env), false);
    } finally {
      setDraftPreviewHosts([]);
    }
  });
});

Deno.test("deco-hosted preview domain (setDecoSiteHost)", async (t) => {
  await t.step("infers <site>.deco.site and enables the feature", () => {
    setDecoSiteHost("als-storefront");
    try {
      assertEquals(isDraftPreviewEnabled({}), true);
      assertEquals(isDraftHostAllowed("als-storefront.deco.site", {}), true);
      assertEquals(isDraftHostAllowed("other.deco.site", {}), false);
      // A custom production domain is never inferred.
      assertEquals(isDraftHostAllowed("www.als-storefront.com", {}), false);
    } finally {
      setDecoSiteHost(null);
    }
  });

  await t.step("does not allow <env>--<site>.deco.host", () => {
    setDecoSiteHost("farmrio");
    try {
      assertEquals(isDraftHostAllowed("tavano--farmrio.deco.host", {}), false);
      assertEquals(isDraftHostAllowed("tavano--farmrio.deco.site", {}), false);
    } finally {
      setDecoSiteHost(null);
    }
  });

  await t.step(
    "infers the per-deploy envs-<site>--<hash>.decocdn.com host",
    () => {
      setDecoSiteHost("als-storefront");
      try {
        assertEquals(isDraftPreviewEnabled({}), true);
        // The <hash> label changes every deploy — matched as a pattern.
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--4l18ts.decocdn.com", {}),
          true,
        );
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--abc123.decocdn.com", {}),
          true,
        );
        // Wrong site prefix.
        assertEquals(
          isDraftHostAllowed("envs-other-site--4l18ts.decocdn.com", {}),
          false,
        );
        // Missing the `envs-` prefix / the `--` separator.
        assertEquals(
          isDraftHostAllowed("als-storefront--4l18ts.decocdn.com", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("envs-als-storefront-4l18ts.decocdn.com", {}),
          false,
        );
        // Empty hash.
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--.decocdn.com", {}),
          false,
        );
        // The hash must be a single label — no sneaking a nested subdomain under
        // an attacker-controlled *.decocdn.com.
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--x.evil.decocdn.com", {}),
          false,
        );
        // Wrong apex.
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--4l18ts.example.com", {}),
          false,
        );
      } finally {
        setDecoSiteHost(null);
      }
    },
  );

  await t.step(
    "infers the pull request preview <site>-pr-<n>-site.deco.site host",
    () => {
      setDecoSiteHost("acme-storefront");
      try {
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-298-site.deco.site", {}),
          true,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-1-site.deco.site", {}),
          true,
        );
        // Another site's pull request.
        assertEquals(
          isDraftHostAllowed("other-site-pr-298-site.deco.site", {}),
          false,
        );
        // The number is a positive integer: no label, no leading zero, not 0 or empty.
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-abc-site.deco.site", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-012-site.deco.site", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-0-site.deco.site", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr--site.deco.site", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-1.x-site.deco.site", {}),
          false,
        );
        // Missing the `-site` suffix, or off deco's apex.
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-298.deco.site", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-298-site.example.com", {}),
          false,
        );
        assertEquals(
          isDraftHostAllowed(
            "acme-storefront-pr-298-site.deco.site.evil.com",
            {},
          ),
          false,
        );
      } finally {
        setDecoSiteHost(null);
      }
    },
  );

  await t.step(
    "the kill switch also disables the pull request preview host",
    () => {
      setDecoSiteHost("acme-storefront");
      try {
        assertEquals(
          isDraftHostAllowed("acme-storefront-pr-298-site.deco.site", {
            DECO_ALLOWED_PREVIEW_HOSTS: "none",
          }),
          false,
        );
      } finally {
        setDecoSiteHost(null);
      }
    },
  );

  await t.step(
    "the kill switch also disables the per-deploy preview host",
    () => {
      setDecoSiteHost("als-storefront");
      try {
        const env = { DECO_ALLOWED_PREVIEW_HOSTS: "none" };
        assertEquals(isDraftPreviewEnabled(env), false);
        assertEquals(
          isDraftHostAllowed("envs-als-storefront--4l18ts.decocdn.com", env),
          false,
        );
      } finally {
        setDecoSiteHost(null);
      }
    },
  );

  await t.step("is merged ON TOP of the site block, not replacing it", () => {
    setDraftPreviewHosts(["fila.vtex.app"]);
    setDecoSiteHost("als-storefront");
    try {
      assertEquals(isDraftHostAllowed("fila.vtex.app", {}), true);
      assertEquals(isDraftHostAllowed("als-storefront.deco.site", {}), true);
    } finally {
      setDraftPreviewHosts([]);
      setDecoSiteHost(null);
    }
  });

  await t.step("is merged ON TOP of the env escape hatch too", () => {
    setDecoSiteHost("als-storefront");
    try {
      const env = { DECO_ALLOWED_PREVIEW_HOSTS: "other.example" };
      assertEquals(isDraftHostAllowed("other.example", env), true);
      assertEquals(isDraftHostAllowed("als-storefront.deco.site", env), true);
    } finally {
      setDecoSiteHost(null);
    }
  });

  await t.step("a blank/null site name infers no deco-hosted host", () => {
    setDecoSiteHost("   ");
    try {
      // No `<site>.deco.site` inferred; only local dev stays allowed.
      assertEquals(isDraftHostAllowed("anything.deco.site", {}), false);
      assertEquals(isDraftHostAllowed("preview.example", {}), false);
      assertEquals(isDraftHostAllowed("localhost:8000", {}), true);
    } finally {
      setDecoSiteHost(null);
    }
  });

  await t.step("undefined (the random dev fallback) infers no host", () => {
    // runtime/mod.ts passes `resolvedSite` (undefined when the site name falls
    // back to randomSiteName) straight through — an unnamed site infers no
    // deco-hosted domain, though local dev is still allowed.
    setDecoSiteHost(undefined);
    try {
      assertEquals(isDraftHostAllowed("anything.deco.site", {}), false);
      assertEquals(isDraftHostAllowed("preview.example", {}), false);
      assertEquals(isDraftHostAllowed("localhost:8000", {}), true);
    } finally {
      setDecoSiteHost(null);
    }
  });

  await t.step(
    "DECO_ALLOWED_PREVIEW_HOSTS=none kills the inferred host",
    () => {
      setDraftPreviewHosts(["fila.vtex.app"]);
      setDecoSiteHost("als-storefront");
      try {
        // The kill switch wins over the inferred host AND the site block, so a
        // bad rollout can be stopped without a deploy.
        const env = { DECO_ALLOWED_PREVIEW_HOSTS: "none" };
        assertEquals(isDraftPreviewEnabled(env), false);
        assertEquals(
          isDraftHostAllowed("als-storefront.deco.site", env),
          false,
        );
        assertEquals(isDraftHostAllowed("fila.vtex.app", env), false);
      } finally {
        setDraftPreviewHosts([]);
        setDecoSiteHost(null);
      }
    },
  );
});

Deno.test("draftPointerFromRequest", async (t) => {
  await t.step("reads the __deco_draft cookie", () => {
    const req = new Request(
      "https://preview.example/deco/invoke/site/loaders/x.ts",
      {
        headers: {
          cookie: "a=1; __deco_draft=abc.preview-studio.decocms.com@v1; b=2",
        },
      },
    );
    assertEquals(
      draftPointerFromRequest(req),
      "abc.preview-studio.decocms.com@v1",
    );
  });

  await t.step("lets ?__draft= win over the cookie", () => {
    const req = new Request("https://preview.example/p?__draft=h@v2", {
      headers: { cookie: "__deco_draft=h@v1" },
    });
    assertEquals(draftPointerFromRequest(req), "h@v2");
  });

  await t.step("returns null on ?__draft=off even with a cookie", () => {
    const req = new Request("https://preview.example/p?__draft=off", {
      headers: { cookie: "__deco_draft=h@v1" },
    });
    assertEquals(draftPointerFromRequest(req), null);
  });

  await t.step("returns null with neither param nor cookie", () => {
    assertEquals(
      draftPointerFromRequest(new Request("https://preview.example/p")),
      null,
    );
  });

  await t.step(
    "returns null (never throws) on a malformed cookie value",
    () => {
      const req = new Request("https://preview.example/p", {
        headers: { cookie: "__deco_draft=%E0%A4%A" },
      });
      assertEquals(draftPointerFromRequest(req), null);
    },
  );
});

Deno.test("resolveDraftForRequest", async (t) => {
  const ENV = { DECO_ALLOWED_PREVIEW_HOSTS: "preview.example" };
  function invokeReq(host = "preview.example"): Request {
    return new Request(
      "https://preview.example/deco/invoke/site/loaders/x.ts",
      {
        method: "POST",
        headers: {
          "x-forwarded-host": host,
          cookie: `__deco_draft=${encodeURIComponent(`${P}@v1`)}`,
        },
      },
    );
  }

  await t.step(
    "binds the draft when host allowed and pointer resolves",
    async () => {
      clearDraftCache();
      const fetchImpl = (() =>
        Promise.resolve(
          jsonResponse({ "site/x": { value: "draft" } }),
        )) as unknown as typeof fetch;
      assertEquals(
        await resolveDraftForRequest(invokeReq(), { env: ENV, fetchImpl }),
        {
          "site/x": { value: "draft" },
        },
      );
    },
  );

  await t.step(
    "is inert with no allowlist — never touches the network",
    async () => {
      clearDraftCache();
      let called = false;
      const fetchImpl = (() => {
        called = true;
        return Promise.resolve(jsonResponse({}));
      }) as unknown as typeof fetch;
      assertEquals(
        await resolveDraftForRequest(invokeReq(), { env: {}, fetchImpl }),
        null,
      );
      assertEquals(called, false);
    },
  );

  await t.step("refuses a disallowed request host", async () => {
    clearDraftCache();
    let called = false;
    const fetchImpl = (() => {
      called = true;
      return Promise.resolve(jsonResponse({}));
    }) as unknown as typeof fetch;
    assertEquals(
      await resolveDraftForRequest(invokeReq("evil.example"), {
        env: ENV,
        fetchImpl,
      }),
      null,
    );
    assertEquals(called, false);
  });
});

Deno.test("inline __decofile is honoured only with a Studio draft grant", async () => {
  clearDraftCache();
  const decofile = { site: { __resolveType: "site/apps/site.ts" } };
  const body = { __props: { path: "/" }, __decofile: decofile };
  const preview =
    "https://preview.example/live/previews/website/pages/Page.tsx";
  const headers = { host: "preview.example" };
  // every fetch "succeeds": only the pointer decides
  const opts = {
    env: ENV_ON,
    fetchImpl: (() => Promise.resolve(jsonResponse({}))) as typeof fetch,
  };
  const withPointer = (pointer: string) =>
    new Request(`${preview}?__draft=${encodeURIComponent(pointer)}`, {
      headers,
    });
  const dropped = { props: { path: "/" }, decofile: null };

  // anonymous: the decofile is dropped, __props still render
  assertEquals(
    await inlineDecofileFromProps(
      body,
      new Request(preview, { headers }),
      opts,
    ),
    dropped,
  );
  // 2xx sources that prove no grant: the site's own loopback `/.decofile`,
  // a non-API Studio path, a sandbox host under `.decocms.com`
  for (
    const pointer of [
      "127.0.0.1:8000/.decofile@x",
      "localhost:8000/api/o/decofile/m/b?token=t@x",
      "studio.decocms.com/.well-known/openid-configuration@x",
      "h.preview.decocms.com/api/o/decofile/m/b?token=t@x",
    ]
  ) {
    assertEquals(
      await inlineDecofileFromProps(body, withPointer(pointer), opts),
      dropped,
      pointer,
    );
  }
  // the Studio grant the editor appends to the render URL
  assertEquals(
    await inlineDecofileFromProps(body, withPointer(`${P}@v1`), opts),
    { props: { path: "/" }, decofile },
  );
});

Deno.test("applyDraftCookie", async (t) => {
  await t.step("sets the __deco_draft cookie for an allowed host", () => {
    const headers = new Headers();
    applyDraftCookie(
      new Request(
        `https://preview.example/p?__draft=${encodeURIComponent(`${P}@v1`)}`,
        {
          headers: { host: "preview.example" },
        },
      ),
      headers,
      ENV_ON,
    );
    const setCookie = headers.get("set-cookie") ?? "";
    assert(setCookie.includes("__deco_draft="));
    assert(setCookie.includes("HttpOnly"));
  });

  await t.step("clears the cookie on ?__draft=off, on any host", () => {
    const headers = new Headers();
    applyDraftCookie(
      new Request("https://prod.example/p?__draft=off", {
        headers: { host: "prod.example" },
      }),
      headers,
      ENV_ON,
    );
    const setCookie = headers.get("set-cookie") ?? "";
    assert(setCookie.includes("__deco_draft="));
    assert(
      setCookie.toLowerCase().includes("max-age=0") ||
        setCookie.includes("Expires"),
    );
  });

  await t.step("does nothing without a __draft param", () => {
    const headers = new Headers();
    applyDraftCookie(
      new Request("https://preview.example/p", {
        headers: { host: "preview.example" },
      }),
      headers,
      ENV_ON,
    );
    assertEquals(headers.get("set-cookie"), null);
  });

  await t.step("does not set a cookie on a non-allowed host", () => {
    const headers = new Headers();
    applyDraftCookie(
      new Request(
        `https://evil.example/p?__draft=${encodeURIComponent(`${P}@v1`)}`,
        {
          headers: { host: "evil.example" },
        },
      ),
      headers,
      ENV_ON,
    );
    assertEquals(headers.get("set-cookie"), null);
  });
});
