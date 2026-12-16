import { assertEquals } from "@std/assert";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { editorOrigins, parseOrigins } from "../utils/admin.ts";
import LiveControls, { main } from "./LiveControls.tsx";

type Listener = (event: unknown) => void;

const STUDIO = "https://studio.decocms.com";
const g = globalThis as unknown as Record<string, unknown>;

/** Replaces the browser globals the script touches; `restore` puts them back. */
const fakeBrowser = (
  { framed = true, pageOrigin = "https://shop.com" }: {
    framed?: boolean;
    pageOrigin?: string;
  } = {},
) => {
  const listeners: Listener[] = [];
  const parent = {};
  const win: Record<string, unknown> = { location: { origin: pageOrigin } };
  win.parent = framed ? parent : win;

  const previous = (["window", "document", "addEventListener"] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const,
  );
  g.window = win;
  g.document = {
    getElementById: () => ({ textContent: "{}" }),
    body: { addEventListener() {} },
  };
  g.addEventListener = (type: string, fn: Listener) => {
    if (type === "message") listeners.push(fn);
  };

  const restore = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) {
        Object.defineProperty(g, key, descriptor);
      } else {
        delete g[key];
      }
    }
    delete g.ran;
  };
  /** Sends `editor::inject` and tells whether its script ran. */
  const inject = (origin: string, source: unknown = parent) => {
    g.ran = false;
    for (const listener of listeners) {
      listener({
        origin,
        source,
        data: {
          type: "editor::inject",
          args: { script: "globalThis.ran = true" },
        },
      });
    }
    return g.ran;
  };
  return { parent, win, inject, restore };
};

/** The inline module script exactly as the page receives it. */
const renderScript = () => {
  const html = renderToString(
    h(LiveControls, { site: { id: 1, name: "shop" }, page: { id: -1 } }),
  );
  const scripts = [
    ...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g),
  ];
  assertEquals(scripts.length, 1);
  return scripts[0][1];
};
/** Module scripts are strict and have their own scope. */
const runScript = (script: string) => new Function(`"use strict";${script}`)();

Deno.test("editor::inject runs scripts only from the embedding editor", async (t) => {
  await t.step("ignores untrusted origins", () => {
    const { inject, restore } = fakeBrowser();
    try {
      main(editorOrigins);
      for (
        const origin of [
          "https://attacker--site.deco.host",
          "null",
          `${STUDIO}.evil.example`,
          "http://studio.decocms.com",
          // the page's own origin
          "https://shop.com",
          // trusted for framing (adminDomains), not for running scripts
          "https://admin.deco.cx",
          "https://deco.cx",
        ]
      ) {
        assertEquals(inject(origin), false, origin);
      }
    } finally {
      restore();
    }
  });

  await t.step("runs a script from Studio as the parent frame", () => {
    for (const origin of [STUDIO, "https://studio-stg.decocms.com"]) {
      const { inject, restore } = fakeBrowser();
      try {
        main(editorOrigins);
        assertEquals(inject(origin), true, origin);
      } finally {
        restore();
      }
    }
  });

  await t.step("ignores a trusted origin that is not the parent frame", () => {
    const framed = fakeBrowser();
    try {
      main(editorOrigins);
      // a sibling or nested frame, or a window that opened the page
      assertEquals(framed.inject(STUDIO, {}), false);
    } finally {
      framed.restore();
    }
    const topLevel = fakeBrowser({ framed: false });
    try {
      main(editorOrigins);
      // opened with window.open: there is no parent frame
      assertEquals(topLevel.inject(STUDIO, topLevel.win), false);
      assertEquals(topLevel.inject(STUDIO, {}), false);
    } finally {
      topLevel.restore();
    }
  });

  await t.step("never trusts the opaque origin, even when listed", () => {
    const { inject, restore } = fakeBrowser();
    try {
      main(["null"]);
      assertEquals(inject("null"), false);
    } finally {
      restore();
    }
  });

  await t.step("a deployed page ignores an editor on localhost", () => {
    const { inject, restore } = fakeBrowser();
    try {
      main(editorOrigins);
      for (
        const origin of [
          "http://localhost:3000",
          "http://127.0.0.1:4200",
          "http://[::1]:4200",
        ]
      ) {
        assertEquals(inject(origin), false, origin);
      }
    } finally {
      restore();
    }
  });

  await t.step("a page on localhost trusts an editor on localhost", () => {
    for (
      const [pageOrigin, origin, expected] of [
        ["http://localhost:8000", "http://localhost:3000", true],
        ["http://localhost:8000", "http://127.0.0.1:4200", true],
        ["http://[::1]:8000", "http://[::1]:4200", true],
        ["http://localhost:8000", "https://attacker--site.deco.host", false],
        ["http://localhost:8000", "http://localhost.evil.example", false],
        ["http://localhost:8000", "ftp://localhost", false],
        ["http://localhost:8000", "null", false],
      ] as const
    ) {
      const { inject, restore } = fakeBrowser({ pageOrigin });
      try {
        main(editorOrigins);
        assertEquals(inject(origin), expected, `${pageOrigin} <- ${origin}`);
      } finally {
        restore();
      }
    }
  });

  await t.step("messages without data do not throw", () => {
    const { restore } = fakeBrowser();
    try {
      let onMessage: Listener = () => {};
      g.addEventListener = (_type: string, fn: Listener) => {
        onMessage = fn;
      };
      main(editorOrigins);
      onMessage({ origin: STUDIO, data: null });
      onMessage({ origin: STUDIO, data: "text" });
    } finally {
      restore();
    }
  });
});

// The page never calls `main` as a module function: it receives the function
// as text plus its argument. This runs that text, so a helper moved out of
// the function or a list that is not passed along is caught.
Deno.test("the rendered script enforces the same rules", () => {
  const script = renderScript();
  for (
    const [pageOrigin, framed, fromParent, origin, expected] of [
      ["https://shop.com", true, true, STUDIO, true],
      ["https://shop.com", true, true, "https://evil.example", false],
      ["https://shop.com", true, true, "https://admin.deco.cx", false],
      ["https://shop.com", true, true, "null", false],
      ["https://shop.com", true, true, "http://localhost:3000", false],
      ["https://shop.com", true, false, STUDIO, false],
      ["https://shop.com", false, true, STUDIO, false],
      ["http://localhost:8000", true, true, "http://localhost:3000", true],
    ] as const
  ) {
    const { parent, win, inject, restore } = fakeBrowser({
      framed,
      pageOrigin,
    });
    try {
      runScript(script);
      const source = framed ? (fromParent ? parent : {}) : win;
      assertEquals(
        inject(origin, source),
        expected,
        `page=${pageOrigin} framed=${framed} fromParent=${fromParent} origin=${origin}`,
      );
    } finally {
      restore();
    }
  }
});

Deno.test("editor origins", async (t) => {
  await t.step("only Studio is trusted by default", () => {
    assertEquals(
      editorOrigins.slice(0, 2),
      [STUDIO, "https://studio-stg.decocms.com"],
    );
    assertEquals(
      editorOrigins.slice(2),
      parseOrigins(Deno.env.get("DECO_EDITOR_TRUSTED_ORIGINS")),
    );
  });

  await t.step("DECO_EDITOR_TRUSTED_ORIGINS entries are normalized", () => {
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      assertEquals(parseOrigins(undefined), []);
      assertEquals(parseOrigins(""), []);
      assertEquals(
        parseOrigins(
          " https://Editor.Example.com/ ,http://localhost:4200/some/path,,https://a.example:8443",
        ),
        [
          "https://editor.example.com",
          "http://localhost:4200",
          "https://a.example:8443",
        ],
      );
      assertEquals(warnings.length, 0);
      // Not origins a browser reports for an editor window: all dropped.
      assertEquals(
        parseOrigins(
          "null,editor.example.com,localhost:3000,*,javascript:alert(1),data:text/html;x,file:///tmp/a.html",
        ),
        [],
      );
      assertEquals(warnings.length, 7);
    } finally {
      console.warn = warn;
    }
  });
});
