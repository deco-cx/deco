import { assert, assertEquals } from "@std/assert";
import {
  countRules,
  DEFAULT_STATIC_CACHE_CONTROL,
  MAX_HEADER_RULES,
  STATIC_CACHE_EXTENSIONS,
  staticCacheRules,
} from "./workerd_headers.ts";

Deno.test("staticCacheRules: one rule per asset type, default value", () => {
  const out = staticCacheRules("");
  assertEquals(countRules(out), STATIC_CACHE_EXTENSIONS.length);
  assert(
    out.includes("/*.woff2\n  Cache-Control: " + DEFAULT_STATIC_CACHE_CONTROL),
  );
  assert(out.includes("/*.ico\n"));
  assert(out.includes("/*.webmanifest\n"));
  // never documents, scripts or styles
  for (const ext of ["html", "js", "css", "json"]) {
    assert(!out.includes(`/*.${ext}\n`), ext);
  }
});

Deno.test("staticCacheRules: custom value", () => {
  assert(
    staticCacheRules("", "public, max-age=60").includes(
      "Cache-Control: public, max-age=60",
    ),
  );
});

Deno.test("staticCacheRules: off / empty disables", () => {
  for (const v of ["off", "none", "false", "", "  "]) {
    assertEquals(staticCacheRules("", v), "");
  }
});

Deno.test("staticCacheRules: site Cache-Control wins", () => {
  assertEquals(
    staticCacheRules("/fonts/*\n  cache-control: public, max-age=5\n"),
    "",
  );
});

Deno.test("staticCacheRules: other site headers are kept compatible", () => {
  const site = "/*\n  X-Frame-Options: DENY\n";
  assert(staticCacheRules(site).length > 0);
});

Deno.test("staticCacheRules: skipped when over the rule limit", () => {
  const site = Array.from(
    { length: MAX_HEADER_RULES - 1 },
    (_, i) => `/p${i}\n  X-A: 1\n`,
  ).join("\n");
  assertEquals(staticCacheRules(site, undefined, 1), "");
});
