// deno-lint-ignore-file no-explicit-any
import { assert } from "@std/assert";
import type { Resolver, ResolverMap } from "../core/resolver.ts";
import defaults, { isExternallyResolvable } from "./defaults.ts";

const typed = (type: string): Resolver =>
  Object.assign((props: any) => props, { type });

const ctx = {
  resolvers: {
    ...defaults,
    "site/loaders/products.ts": typed("loaders"),
    "site/actions/cart.ts": typed("actions"),
    "site/sections/Widget.tsx": typed("sections"),
    "site/apps/hub.ts": typed("apps"),
    "website/matchers/always.ts": typed("matchers"),
  } as unknown as ResolverMap,
  resolvables: {
    "Saved Products": { __resolveType: "site/loaders/products.ts" },
    "Saved Widget": { __resolveType: "site/sections/Widget.tsx" },
    "Alias of Saved Widget": { __resolveType: "Saved Widget" },
    "Saved Preview": {
      __resolveType: "preview",
      block: "site/sections/Widget.tsx",
    },
    "Loop A": { __resolveType: "Loop B" },
    "Loop B": { __resolveType: "Loop A" },
  } as Record<string, any>,
};

Deno.test("isExternallyResolvable allows loaders, actions and data built-ins", () => {
  for (
    const name of [
      "site/loaders/products.ts",
      "site/actions/cart.ts",
      "Saved Products",
      "resolved",
      "selectKeys",
      "mergeProps",
    ]
  ) {
    assert(isExternallyResolvable(name, ctx), name);
  }
});

Deno.test("isExternallyResolvable refuses anything else", () => {
  for (
    const value of [
      "site/sections/Widget.tsx",
      "site/apps/hub.ts",
      "website/matchers/always.ts",
      "Saved Widget",
      "Alias of Saved Widget",
      // built-ins that run a block by name or hand out the decofile
      "preview",
      "invoke",
      "Saved Preview",
      "state",
      "resolvables",
      "resolvers",
      // cannot tell
      "Loop A",
      "nothing",
      "constructor",
      "__proto__",
      // the engine looks these up as strings: ["x"] finds "x"
      ["site/sections/Widget.tsx"],
      { toString: () => "site/loaders/products.ts" },
      1,
      null,
    ]
  ) {
    assert(!isExternallyResolvable(value, ctx), String(value));
  }
});
