// deno-lint-ignore-file no-explicit-any
import { assertEquals, assertThrows } from "@std/assert";
import { installDenoShim, servedHandler } from "./deno.ts";

/**
 * Installs the shim as on workerd (no `Deno`, no `process`), returns it, and
 * restores the real globals.
 */
function shimmedDeno(): any {
  const g = globalThis as any;
  const hidden = ["Deno", "process"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(g, name)!] as const
  );
  const addEventListener = g.addEventListener;
  for (const [name] of hidden) delete g[name];
  try {
    installDenoShim();
    return g.Deno;
  } finally {
    for (const [name, desc] of hidden) Object.defineProperty(g, name, desc);
    g.addEventListener = addEventListener;
  }
}

Deno.test("Deno.test and Deno.bench are no-ops, with .ignore and .only", () => {
  const shim = shimmedDeno();
  const fail = () => {
    throw new Error("must not run");
  };
  for (const run of [shim.test, shim.bench]) {
    assertEquals(run("x", fail), undefined);
    assertEquals(run.ignore("x", fail), undefined);
    assertEquals(run.only("x", fail), undefined);
  }
});

Deno.test("Deno.serve records the handler instead of listening", async () => {
  const shim = shimmedDeno();
  const handler = () => new Response("ok");
  for (
    const args of [
      [handler],
      [{ handler, port: 8000 }],
      [{ port: 8000 }, handler],
    ]
  ) {
    (globalThis as any)[Symbol.for("deco.workerd.servedHandler")] = undefined;
    const server = shim.serve(...args);
    assertEquals(servedHandler(), handler);
    await server.shutdown();
    await server.finished;
    assertEquals(servedHandler(), undefined);
  }
  assertThrows(() => shim.serve({ port: 8000 }), TypeError);
});

Deno.test("Deno.serve finishes when its signal aborts", async () => {
  const shim = shimmedDeno();
  const first = () => new Response("1"), second = () => new Response("2");
  const controller = new AbortController();
  const server = shim.serve({ signal: controller.signal }, first);
  shim.serve(second);
  controller.abort();
  await server.finished;
  assertEquals(servedHandler(), second); // only its own handler is dropped
  const again = shim.serve(second);
  await shim.serve(second).shutdown();
  assertEquals(servedHandler(), undefined);
  shim.serve(second);
  await again.shutdown(); // same handler, not the current server
  assertEquals(servedHandler(), second);
  await shim.serve({ signal: AbortSignal.abort() }, first).finished;
  assertEquals(servedHandler(), undefined);
});
