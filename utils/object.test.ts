import { assertArrayIncludes, assertEquals, assertThrows } from "@std/assert";
import { pickPaths, UnsafeKeyError } from "../utils/object.ts";

Deno.test("pickpaths", async (t) => {
  const testObj = {
    a: {
      b: {
        c: 1,
        h: "b",
      },
      d: "a",
    },
    k: {
      y: [{ z: 2 }, { t: 3, z: 3 }],
    },
  };
  await t.step("should pick nested paths", () => {
    const result = pickPaths(testObj, ["a.b.c" as const]);
    assertArrayIncludes(
      Object.keys(result),
      ["a"],
      'object keys should include "a"',
    );
    assertEquals(
      Object.keys(result).length,
      1,
      "object keys should have length 1",
    );
    assertArrayIncludes(
      Object.keys(result.a),
      ["b"],
      'keys of object["a"] should include "b"',
    );
    assertEquals(
      Object.keys(result.a).length,
      1,
      'keys of object["a"] should have length 1',
    );
    assertArrayIncludes(
      Object.keys(result.a.b),
      ["c"],
      'keys of object["a"]["b"] should include "c"',
    );
    assertEquals(
      Object.keys(result.a.b).length,
      1,
      'keys of object["a"]["b"] should have length 1',
    );
  });

  await t.step("should pick multiple", () => {
    const result = pickPaths(testObj, ["a.b.c" as const, "k.y.z" as const]);
    assertEquals(result.a.b.c, testObj.a.b.c);
    assertEquals((result.a.b as Record<string, unknown>).h, undefined);
    assertArrayIncludes(result.k.y, [{ z: 2 }, { z: 3 }]);
  });

  await t.step("should pick array", () => {
    type OtherObj = (typeof testObj)[];
    const arrTest: OtherObj = [testObj, testObj];
    const [result, result2] = pickPaths(arrTest, [
      "a.b.c" as const,
      "k.y.z" as const,
    ]);
    assertEquals(result.a.b.c, testObj.a.b.c);
    assertEquals((result.a.b as Record<string, unknown>).h, undefined);
    assertArrayIncludes(result.k.y, [{ z: 2 }, { z: 3 }]);
    assertEquals(result2.a.b.c, testObj.a.b.c);
    assertEquals((result2.a.b as Record<string, unknown>).h, undefined);
    assertArrayIncludes(result2.k.y, [{ z: 2 }, { z: 3 }]);
  });
});

import { bodyFromUrl } from "./http.ts";
import { buildObj } from "./object.ts";
import selectKeysManifest from "../engine/manifest/defaults.ts";

// handler.tsx first avoids a circular-import init-order error in middleware.ts
await import("../runtime/handler.tsx");
const { createHandler } = await import("../runtime/middleware.ts");

const b64 = (o: unknown) => btoa(encodeURIComponent(JSON.stringify(o)));
const clean = () => {
  assertEquals(({} as Record<string, unknown>).redirect, undefined);
  assertEquals(Object.keys(Object.prototype), []);
  assertEquals(
    Object.getOwnPropertyNames(Object.prototype).includes("redirect"),
    false,
  );
};

Deno.test("prototype pollution: bodyFromUrl query string", () => {
  const vectors = [
    "__proto__.redirect=BAD",
    "constructor.prototype.redirect=BAD",
    "a.__proto__.redirect=BAD",
    "a.constructor.prototype.redirect=BAD",
    "a.b.constructor.prototype.redirect=BAD",
    "__proto__[0].redirect=BAD",
    "a[0].__proto__.redirect=BAD",
    "constructor[0].prototype.redirect=BAD",
    "%5F%5Fproto%5F%5F.redirect=BAD",
    "%255F%255Fproto%255F%255F.redirect=BAD",
    "%25255F%25255Fproto%25255F%25255F.redirect=BAD",
    "a.%2563onstructor.prototype.redirect=BAD",
  ];
  for (const v of vectors) {
    assertThrows(
      () => bodyFromUrl("props", new URL(`http://x/live/invoke/a?${v}`)),
      UnsafeKeyError,
    );
    clean();
  }
  // inherited (non-hostile-named) keys are never written through
  for (const v of ["toString.redirect=BAD", "hasOwnProperty.redirect=BAD"]) {
    bodyFromUrl("props", new URL(`http://x/live/invoke/a?${v}`));
    clean();
  }
  assertEquals(typeof Object.prototype.toString, "function");
  assertEquals(
    Object.hasOwn(Object.prototype.toString, "redirect"),
    false,
  );
});

Deno.test("prototype pollution: legit paths still work", () => {
  const r = bodyFromUrl("props", new URL("http://x/?a.b=1&c[0].d=x&e=y"));
  assertEquals(r.a.b, "1");
  assertEquals(r.c[0].d, "x");
  assertEquals(r.e, "y");
});

Deno.test("prototype pollution: buildObj directly", () => {
  const o = {};
  assertThrows(
    () => buildObj(o, [["__proto__", "redirect"], "BAD"]),
    UnsafeKeyError,
  );
  assertThrows(
    () => buildObj(o, [["constructor", "prototype", "redirect"], "BAD"]),
    UnsafeKeyError,
  );
  clean();
  assertEquals(Object.keys(o), []);
});

Deno.test("prototype pollution: base64 props", () => {
  const payloads = [
    JSON.parse('{"__proto__":{"redirect":"BAD"}}'),
    { constructor: { prototype: { redirect: "BAD" } } },
    {
      __resolveType: "selectKeys",
      obj: { a: 1 },
      keys: ["constructor.prototype.redirect"],
    },
  ];
  for (const p of payloads) {
    const url = new URL(`http://x/?props=${encodeURIComponent(b64(p))}`);
    assertThrows(() => bodyFromUrl("props", url), UnsafeKeyError);
    clean();
  }
});

Deno.test("prototype pollution: selectKeys / pickPaths", () => {
  // deno-lint-ignore no-explicit-any
  const selectKeys = (selectKeysManifest as any).selectKeys;
  const obj = { a: { b: 1 }, list: [{ x: 1 }] };
  for (
    const k of [
      "constructor.prototype.redirect",
      "__proto__.redirect",
      "a.constructor.prototype.redirect",
      "a.__proto__.redirect",
      "list.constructor.prototype.redirect",
      "%5F%5Fproto%5F%5F.redirect",
    ]
  ) {
    assertThrows(() => selectKeys({ obj, keys: [k] }), UnsafeKeyError);
    assertThrows(() => pickPaths(obj, [k] as never), UnsafeKeyError);
    clean();
  }
  // inherited keys are skipped, not written
  selectKeys({ obj, keys: ["toString.redirect"] });
  clean();
  assertEquals(typeof Object.prototype.toString, "function");
  assertEquals(
    Object.hasOwn(Object.prototype.toString, "redirect"),
    false,
  );
  assertEquals(selectKeys({ obj, keys: ["a.b"] }), { a: { b: 1 } });
});

Deno.test("prototype pollution: routes answer 400 without echoing payload", async () => {
  const handler = createHandler(
    ((ctx: { req: { raw: Request } }) => {
      bodyFromUrl("props", new URL(ctx.req.raw.url));
      return new Response("ok");
    }) as never,
  );
  const hostile = [
    "http://x/live/invoke/a?__proto__.redirect=BAD",
    `http://x/live/invoke/a?props=${
      encodeURIComponent(b64({
        __resolveType: "selectKeys",
        obj: {},
        keys: ["constructor.prototype.redirect"],
      }))
    }`,
  ];
  for (const u of hostile) {
    const ctx = { req: { raw: new Request(u), routePath: "/" }, var: {} };
    // deno-lint-ignore no-explicit-any
    const res = await (handler as any)(ctx, () => {}) as Response;
    assertEquals(res.status, 400);
    assertEquals((await res.text()).includes("BAD"), false);
    clean();
  }
  // deno-lint-ignore no-explicit-any
  const ok = await (handler as any)(
    { req: { raw: new Request("http://x/?a.b=1"), routePath: "/" }, var: {} },
    () => {},
  ) as Response;
  assertEquals(ok.status, 200);
});
