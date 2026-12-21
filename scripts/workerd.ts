/**
 * Builds and runs a deco site as a Cloudflare Worker (experimental): a Fresh
 * site, or a site without Fresh whose `main.ts` calls `Deno.serve` (the HTMX
 * template). Run it from the site root:
 *
 *   deno eval 'import "@deco/deco/scripts/workerd"' -- init   # wrangler.jsonc
 *   deno eval 'import "@deco/deco/scripts/workerd"' -- build  # dist/worker
 *   deno eval 'import "@deco/deco/scripts/workerd"' -- dev    # wrangler dev
 *
 * `build` needs Deno >= 2.4 (`deno bundle`) and, for a Fresh site, the Fresh
 * snapshot in _fresh/ (`deno task build`). Output:
 *
 *   dist/worker/server/index.js  Worker entry (createWorker from ./workerd)
 *   dist/worker/server/app.js    the site: Fresh + deco + apps, one bundle
 *   dist/worker/server/vfs.js    .deco/blocks, _fresh/snapshot.json, deno.json,
 *                                site files the decofile reads (redirects CSV)
 *   dist/worker/assets/          static/ + islands at /_frsh/js/<BUILD_ID>/
 *
 * Flags: `--no-minify`. Set DECO_LINK=/path/to/deco to bundle against a local
 * deco checkout (its version must match the site's @deco/deco).
 */
import { copy, emptyDir, exists, walk } from "@std/fs";
import { join, relative, resolve, SEPARATOR, toFileUrl } from "@std/path";
import { SCHEMAS_FILE } from "../runtime/workerd/worker.ts";
import {
  decofileLocalFiles,
  importResolver,
  nodeModeInterop,
  offersItself,
  resolvedTargets,
  rewriteModuleUrls,
  SITE_MODULE_DIRS,
  SITE_MODULES_KEY,
  siteModuleRegistry,
} from "./workerd_rewrite.ts";

const ROOT = Deno.cwd();
const OUT = join(ROOT, "dist", "worker");
const SERVER = join(OUT, "server");
const ASSETS = join(OUT, "assets");
const SRC = join(OUT, "src");
const FRESH = join(ROOT, "_fresh");
/** `_headers` rule for the Fresh island bundles (immutable: the path has the
 *  build id). */
// `! Cache-Control` first: Workers joins the values of every matching rule,
// so a site rule such as `/*` would otherwise be combined with ours.
const ISLANDS_HEADERS = `/_frsh/js/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
`;
/** Workers Static Assets limit on `_headers` rules. */
const MAX_HEADER_RULES = 100;

/** The site's `_headers` files (if any), followed by the islands rule when the
 *  site has islands (Fresh). */
const mergeHeaders = async (
  sources: string[],
  islands: boolean,
): Promise<string> => {
  const parts: string[] = [];
  for (const source of sources) {
    if (await exists(source)) {
      parts.push((await Deno.readTextFile(source)).trimEnd());
    }
  }
  // A rule starts with an unindented URL pattern (comments start with #).
  const rules =
    parts.join("\n").split("\n").filter((line) =>
      line.trim() !== "" && !/^\s/.test(line) && !line.startsWith("#")
    ).length;
  if (rules + (islands ? 1 : 0) > MAX_HEADER_RULES) {
    fail(
      `static/_headers has ${rules} rules` +
        (islands
          ? "; adding the islands cache rule would exceed "
          : ", over ") +
        `the ${MAX_HEADER_RULES}-rule limit of Workers Static ` +
        "Assets. Merge some rules (e.g. into a wildcard).",
    );
  }
  return [...parts, ...islands ? [ISLANDS_HEADERS] : []].join("\n\n");
};
/** Deno.cwd() inside the Worker. */
const APP_ROOT = "/app";
const WRANGLER_CONFIG = join(ROOT, "wrangler.jsonc");
/** The workerd date this build was tested with (node:perf_hooks, etc.). */
const COMPATIBILITY_DATE = "2026-11-01";

const fail = (message: string): never => {
  console.error(`workerd: ${message}`);
  Deno.exit(1);
};

const readSiteConfig = async () => {
  const path = join(ROOT, "deno.json");
  if (!(await exists(path))) fail("run it from a site root with deno.json");
  return JSON.parse(await Deno.readTextFile(path)) as {
    imports?: Record<string, string>;
    [key: string]: unknown;
  };
};

/** The `DECO_KV` id `init` writes; the builder replaces it. */
const KV_PLACEHOLDER_ID = "deco-kv-local";

const wranglerConfig = (name: string) =>
  `{
  // Cloudflare Worker for this deco site. Build: dist/worker (see
  // @deco/deco/scripts/workerd). Secrets: \`npx wrangler secret put NAME\`.
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": ${JSON.stringify(name)},
  "main": "dist/worker/server/index.js",
  "compatibility_date": "${COMPATIBILITY_DATE}",
  "compatibility_flags": ["nodejs_compat"],
  // Already bundled by \`deno bundle\`; wrangler only uploads.
  "no_bundle": true,
  "base_dir": "dist/worker/server",
  "find_additional_modules": true,
  "rules": [{ "type": "ESModule", "globs": ["**/*.js"] }],
  "assets": { "directory": "dist/worker/assets", "binding": "ASSETS" },
  // No *.workers.dev / preview URLs: they bypass the zone WAF that blocks
  // /.decofile and /deco/meta on the site's real hostnames.
  "workers_dev": false,
  "preview_urls": false,
  "observability": { "enabled": true },
  // The site's route (www.<store>/*) wins over the collector's */_dq/* route,
  // so the Worker forwards the Deco Analytics tag (/_dq/*) over this binding.
  "services": [{ "binding": "DECO_ANALYTICS", "service": "deco-analytics" }],
  // Fast deploy: content from KV, no rebuild on a publish (see
  // runtime/workerd/README.md in deco). The control-plane builder replaces
  // this id with the site's own namespace; locally, wrangler dev simulates it.
  "kv_namespaces": [{ "binding": "DECO_KV", "id": "${KV_PLACEHOLDER_ID}" }],
  "vars": {
    "DECO_SITE_NAME": ${JSON.stringify(name)},
    "DECO_FAST_DEPLOY": "1"
  }
}
`;

async function init() {
  if (await exists(WRANGLER_CONFIG)) {
    console.log("wrangler.jsonc already exists");
    return;
  }
  const name = Deno.env.get("DECO_SITE_NAME") ??
    ROOT.split("/").filter(Boolean).pop()!;
  await Deno.writeTextFile(WRANGLER_CONFIG, wranglerConfig(name));
  console.log(`created wrangler.jsonc for "${name}"`);
}

const run = async (cmd: string, args: string[], quiet = false) => {
  const { code, stderr } = await new Deno.Command(cmd, {
    args,
    cwd: ROOT,
    stdout: "inherit",
    stderr: quiet ? "piped" : "inherit",
  }).output();
  if (code !== 0) {
    if (quiet) console.error(new TextDecoder().decode(stderr));
    Deno.exit(code);
  }
};

/** CommonJS default imports as on Deno (workerd_rewrite.ts nodeModeInterop).
 *  Throws (no `fail`): the build's `finally` still removes its temp config. */
const cjsInterop = (body: string, path: string): string => {
  try {
    return nodeModeInterop(body);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
};

/**
 * workerd runs every module body in "global scope", where timers, random
 * values and I/O are forbidden, even for modules imported lazily from a
 * handler. Fresh, deco and the apps do all three at module level. This turns
 * the (unminified) bundle into a module that only exports `boot()`, whose
 * body is the original bundle; `node:*` imports stay at the top level.
 */
const wrapInBoot = async (path: string, selfUrl: string) => {
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of (await Deno.readTextFile(path)).split("\n")) {
    if (/^import .* from "node:[^"]+";$/.test(line)) imports.push(line);
    else body.push(line);
  }
  // The bundle ends with `export {\n  a,\n  b as c\n};` (plus legal comments).
  const start = body.lastIndexOf("export {");
  const end = body.indexOf("};", start);
  if (start === -1 || end === -1) fail(`no export block in ${path}`);
  const exported = body.splice(start, end - start + 1).join("\n")
    .replace(/^export \{/, "")
    .replace(/\};?\s*$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [local, name] = s.split(/\s+as\s+/);
      return `${name ?? local}: ${local}`;
    });
  await Deno.writeTextFile(
    path,
    [
      ...imports,
      "export async function boot() {",
      // Site modules' runtime import() of other site modules (workerd_rewrite).
      importResolver(APP_ROOT),
      // import.meta.url is undefined on workerd: each site module gets its own
      // URL under APP_ROOT, everything else the bundle's (workerd_rewrite.ts).
      rewriteModuleUrls(cjsInterop(body.join("\n"), path), {
        selfUrl,
        appRoot: APP_ROOT,
        onFallback: (module) =>
          console.warn(
            `warning: ${module} could not be tokenized; its import.meta / ` +
              "import( were rewritten as text (strings included)",
          ),
        sourceOf: (module) => {
          try {
            return Deno.readTextFileSync(join(ROOT, module));
          } catch {
            return null;
          }
        },
        onThisSkipped: (module, reason) =>
          console.warn(
            `warning: ${module}: ${reason}; its top-level \`this\` stays ` +
              "`void 0` in the bundle",
          ),
      }),
      `return { ${exported.join(", ")} };`,
      "}",
    ].join("\n"),
  );
};

/** A Fresh site has `fresh.gen.ts`; without it, the site's `main.ts` serves
 *  with `Deno.serve` (e.g. deco's HTMX bindings). */
const isFreshSite = () => exists(join(ROOT, "fresh.gen.ts"));

async function build() {
  const minify = !Deno.args.includes("--no-minify");
  const siteConfig = await readSiteConfig();
  const fresh = await isFreshSite();
  if (fresh && !(await exists(join(FRESH, "snapshot.json")))) {
    fail("missing _fresh/snapshot.json, run `deno task build` first");
  }
  if (!fresh && !(await exists(join(ROOT, "main.ts")))) {
    fail("no fresh.gen.ts and no main.ts: nothing to serve");
  }
  if (!siteConfig.imports?.["deco/"]) {
    fail('the site import map needs "deco/" (used by deco/plugins/deco.ts)');
  }

  await emptyDir(OUT);
  await Deno.mkdir(SERVER, { recursive: true });
  await Deno.mkdir(SRC, { recursive: true });

  // 1. Static assets: static/ and the Fresh islands.
  if (await exists(join(ROOT, "static"))) {
    await copy(join(ROOT, "static"), ASSETS, { overwrite: true });
  } else {
    await Deno.mkdir(ASSETS, { recursive: true });
  }
  const snapshot = fresh
    ? JSON.parse(
      await Deno.readTextFile(join(FRESH, "snapshot.json")),
    ) as Snapshot
    : undefined;
  if (snapshot) {
    const islandsDir = join(ASSETS, "_frsh", "js", snapshot.build_id);
    await Deno.mkdir(islandsDir, { recursive: true });
    for (const file of Object.keys(snapshot.files)) {
      await Deno.copyFile(join(FRESH, file), join(islandsDir, file));
    }
  }
  if (fresh && await exists(join(FRESH, "static"))) {
    await copy(join(FRESH, "static"), ASSETS, { overwrite: true });
  }
  // Workers Static Assets answers these files before the Worker runs, so it
  // also sets their headers (default: `max-age=0, must-revalidate`). Island
  // bundles live under the build id, like Fresh serves them on Deno: cache them
  // for a year. The site's own `_headers` (static/ and Fresh's static/) is
  // kept, ours is appended.
  await Deno.writeTextFile(
    join(ASSETS, "_headers"),
    await mergeHeaders([
      join(ROOT, "static", "_headers"),
      // Without Fresh, _fresh/ can only be a leftover.
      ...fresh ? [join(FRESH, "static", "_headers")] : [],
    ], fresh),
  );

  // A copy of the site config for the deno subprocesses (schemas, bundles),
  // so DECO_LINK can add `links`. Removed at the end.
  const config = join(ROOT, ".deno.worker.json");
  const linkEnv = Deno.env.get("DECO_LINK");
  const link = linkEnv ? resolve(ROOT, linkEnv) : undefined;
  await Deno.writeTextFile(
    config,
    JSON.stringify({
      ...siteConfig,
      nodeModulesDir: "none",
      // Relative to the config: on Windows an absolute `C:\...` link loads, but
      // Deno then resolves the linked package's exports one directory up.
      ...(link ? { links: [relative(ROOT, link).replaceAll("\\", "/")] } : {}),
    }),
  );
  try {
    await buildServer(siteConfig, snapshot, config, minify, link);
  } finally {
    await Deno.remove(config);
  }

  for (const file of ["index.js", "app.js", "vfs.js"]) {
    const { size } = await Deno.stat(join(SERVER, file));
    console.log(`${file.padEnd(9)} ${(size / 1024 / 1024).toFixed(2)} MB`);
  }
  if (!(await exists(WRANGLER_CONFIG))) {
    console.log("no wrangler.jsonc yet: run the `init` command");
  } else {
    // An existing config is not rewritten by `init`: flag what it misses.
    const text = await Deno.readTextFile(WRANGLER_CONFIG);
    if (!text.includes('"DECO_ANALYTICS"')) {
      console.warn(
        'warning: wrangler.jsonc has no "DECO_ANALYTICS" service binding to ' +
          '"deco-analytics". Without it the site\'s route answers /_dq/* with ' +
          "the site, and Deco Analytics collects nothing.",
      );
    }
    for (const key of ["workers_dev", "preview_urls"]) {
      if (!new RegExp(`"${key}"\\s*:\\s*false`).test(text)) {
        console.warn(
          `warning: wrangler.jsonc should set "${key}": false. A *.workers.dev ` +
            "or preview URL bypasses the zone WAF that blocks /.decofile and " +
            "/deco/meta.",
        );
      }
    }
    // The control-plane builder replaces it; a hand-made `wrangler deploy`
    // would fail on a namespace that doesn't exist.
    if (text.includes(`"${KV_PLACEHOLDER_ID}"`)) {
      console.warn(
        `warning: DECO_KV still has the placeholder id "${KV_PLACEHOLDER_ID}". ` +
          "Fine with wrangler dev and the control-plane builder; for a " +
          "hand-made deploy, set your namespace id (`npx wrangler kv namespace " +
          "create`) or remove the binding and DECO_FAST_DEPLOY.",
      );
    }
  }
}

type Snapshot = { build_id: string; files: Record<string, string[]> };

type Site = (file: string) => string;
type Registry = { imports: string; register: string };

/** The app of a Fresh site: Fresh's handler over the site manifest. */
const freshApp = (site: Site, registry: Registry) =>
  `import { createHandler } from "$fresh/server.ts";
import { Context } from "@deco/deco";
import { freshForWorkerd } from "@deco/deco/workerd";
import * as DispatchAsyncRender from "deco/runtime/fresh/islands/DispatchAsyncRender.tsx";
import manifest from "${site("fresh.gen.ts")}";
import config from "${site("fresh.config.ts")}";
${registry.imports}

${registry.register}

export async function createApp() {
  const app = freshForWorkerd(manifest, config, {
    pluginIslands: { "DispatchAsyncRender.tsx": DispatchAsyncRender },
    root: "${APP_ROOT}",
  });
  const handler = await createHandler(app.manifest, app.config);
  // Finish deco's boot (decofile, app install) in the request that started
  // it: workerd cancels a request's pending I/O when the request ends, so a
  // first request answered early (a middleware 403, a static file) would
  // leave the boot hanging for every later request. The deco Fresh plugin
  // starts Deco.init on import; it sets the runtime once it has the context.
  const deadline = Date.now() + 30_000;
  while (!Context.active().runtime) {
    if (Date.now() > deadline) {
      // A boot failure: createWorker retries it on the next request.
      throw new Error("deco did not initialize within 30s");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await Context.active().runtime;
  return handler;
}
`;

/**
 * The app of a site whose `main.ts` serves with `Deno.serve` (no Fresh): the
 * Deno shim records the handler instead of listening (`servedHandler`).
 * `main.ts` awaits deco's boot before it calls `Deno.serve`, so importing it
 * finishes the boot in the request that started it.
 *
 * `main.ts` runs as it is imported and may already ask for a site module, so
 * the registry is a module of its own, evaluated first. So may the modules of
 * the site manifest: it is registered by a second one (`manifest.ts`).
 */
const serveApp = (site: Site) =>
  `import { servedHandler } from "@deco/deco/workerd";
import "./registry.ts";
import "./manifest.ts";
import "${site("main.ts")}";

export function createApp() {
  const handler = servedHandler();
  if (!handler) throw new Error("main.ts did not call Deno.serve");
  return handler;
}
`;

async function buildServer(
  siteConfig: Record<string, unknown>,
  /** The Fresh snapshot; absent for a site that serves with `Deno.serve`. */
  snapshot: Snapshot | undefined,
  config: string,
  minify: boolean,
  link: string | undefined,
) {
  // 2. Files the runtime reads at boot, served by the Deno shim.
  const files: Record<string, string> = {
    ...(snapshot
      ? { [`${APP_ROOT}/_fresh/snapshot.json`]: JSON.stringify(snapshot) }
      : {}),
    [`${APP_ROOT}/deno.json`]: JSON.stringify(siteConfig),
    // Fresh walks the static dir; Workers Static Assets serves it instead.
    [`${APP_ROOT}/static/`]: "",
  };
  const blocks = join(ROOT, ".deco", "blocks");
  const decofile: unknown[] = [];
  if (await exists(blocks)) {
    for await (const entry of walk(blocks, { includeDirs: false })) {
      const text = await Deno.readTextFile(entry.path);
      // POSIX separators: a build on Windows would embed `.deco\blocks\x`,
      // and the shim (always POSIX) would find no blocks folder.
      files[`${APP_ROOT}/${relative(ROOT, entry.path).replaceAll("\\", "/")}`] =
        text;
      if (entry.path.endsWith(".json")) {
        try {
          decofile.push(JSON.parse(text));
        } catch {
          // Not a block the runtime can read either.
        }
      }
    }
  }
  // Site files the decofile reads by path (a redirects CSV): on disk for
  // Deno, so they must be in the vfs for the Worker.
  // Resolved first, so a symlink cannot embed a file from outside the site.
  const realRoot = await Deno.realPath(ROOT);
  for (const path of decofileLocalFiles(decofile)) {
    const file = join(ROOT, path);
    if (!await exists(file, { isFile: true })) continue;
    const real = await Deno.realPath(file);
    if (!real.startsWith(realRoot + SEPARATOR)) {
      console.warn(
        `warning: not embedding ${path}: it resolves outside the site`,
      );
      continue;
    }
    files[`${APP_ROOT}/${path}`] = await Deno.readTextFile(real);
  }
  // The editor's static schemas (/deco/meta). Generating them parses the
  // site's TypeScript, which the Worker cannot do at runtime.
  const schemasOut = join(OUT, "schemas.gen.json");
  await run(Deno.execPath(), [
    "run",
    "-A",
    "--quiet",
    "--config",
    config,
    // With DECO_LINK, the generator must come from the same checkout as
    // the bundle (links don't redirect this URL's relative imports).
    link
      ? toFileUrl(join(link, "scripts", "workerd_schemas.ts")).href
      : new URL("./workerd_schemas.ts", import.meta.url).href,
    schemasOut,
  ], true);
  files[SCHEMAS_FILE] = await Deno.readTextFile(schemasOut);
  await Deno.remove(schemasOut);
  // Everything Workers Static Assets serves that Fresh may also read, so a
  // `run_worker_first` path goes through the site's middleware and is then
  // served by Fresh (see createWorker): shim path -> [URL path, size]. Static
  // files map to <root>/static, island bundles to <root>/_fresh (the snapshot).
  const islandsPrefix = snapshot
    ? `/_frsh/js/${snapshot.build_id}/`
    : undefined;
  const lazyFiles: Record<string, [string, number]> = {};
  for await (const entry of walk(ASSETS, { includeDirs: false })) {
    const urlPath = `/${relative(ASSETS, entry.path).replaceAll("\\", "/")}`;
    if (["/_headers", "/_redirects", "/.assetsignore"].includes(urlPath)) {
      continue;
    }
    const shimPath = islandsPrefix && urlPath.startsWith(islandsPrefix)
      ? `${APP_ROOT}/_fresh/${urlPath.slice(islandsPrefix.length)}`
      : `${APP_ROOT}/static${urlPath}`;
    lazyFiles[shimPath] = [urlPath, (await Deno.stat(entry.path)).size];
  }
  await Deno.writeTextFile(
    join(SERVER, "vfs.js"),
    `export default ${JSON.stringify(files)};\n` +
      `export const lazyFiles = ${JSON.stringify(lazyFiles)};\n`,
  );

  // 3. Generated sources.
  const site = (file: string) => toFileUrl(join(ROOT, file)).href;
  // Site modules a runtime import() may ask for by their own URL (the
  // storefront template's useComponent(import.meta.url) + Component.tsx).
  const offered: Record<string, string> = {};
  for (const dir of SITE_MODULE_DIRS) {
    if (!(await exists(join(ROOT, dir)))) continue;
    for await (const entry of walk(join(ROOT, dir), { includeDirs: false })) {
      const rel = relative(ROOT, entry.path).replaceAll("\\", "/");
      const source = await Deno.readTextFile(entry.path);
      if (offersItself(rel, source)) offered[`/${rel}`] = site(rel);
      // ...and the site files it names with import.meta.resolve("./x").
      for (const target of resolvedTargets(rel, source)) {
        if (await exists(join(ROOT, target))) {
          offered[`/${target}`] = site(target);
        }
      }
    }
  }
  const registry = siteModuleRegistry(offered);
  if (!snapshot) {
    await Deno.writeTextFile(
      join(SRC, "registry.ts"),
      `${registry.imports}\n\n${registry.register}\n`,
    );
    // `Deco.init` without a `manifest` imports the site's manifest.gen.ts by
    // its path. Offered to every such site: reading main.ts can't tell whether
    // it passes one (it may import only the type).
    await Deno.writeTextFile(
      join(SRC, "manifest.ts"),
      await exists(join(ROOT, "manifest.gen.ts"))
        ? `import * as manifest from ${
          JSON.stringify(site("manifest.gen.ts"))
        };\n\n(globalThis as any)[Symbol.for(${
          JSON.stringify(SITE_MODULES_KEY)
        })]["/manifest.gen.ts"] = manifest;\n`
        : "export {};\n",
    );
  }
  await Deno.writeTextFile(
    join(SRC, "app.ts"),
    snapshot ? freshApp(site, registry) : serveApp(site),
  );
  await Deno.writeTextFile(
    join(SRC, "index.ts"),
    `import { createWorker } from "@deco/deco/workerd";
// @ts-ignore: generated
import files, { lazyFiles } from "./vfs.js";

export default createWorker({
  files,
  lazyFiles,
  // Called without a receiver: the bundle's top-level \`this\` is undefined.
  // @ts-ignore: generated
  boot: () => import("./app.js").then(({ boot }) => boot()).then((a) => a.createApp()),
});
`,
  );

  // 4. Bundles.
  const bundle = (entry: string, out: string, opts: {
    external?: string[];
    minify?: boolean;
  } = {}) =>
    run(Deno.execPath(), [
      "bundle",
      "--quiet",
      "--allow-import",
      "--platform=deno",
      "--config",
      config,
      ...(opts.minify ? ["--minify"] : []),
      ...(opts.external ?? []).flatMap((e) => ["--external", e]),
      "--output",
      join(SERVER, out),
      entry,
    ], true);
  // Fresh only loads esbuild to build islands without a snapshot.
  const external = ["https://deno.land/x/esbuild@*"];
  await bundle(join(SRC, "app.ts"), "app.js", { external });
  // wrapInBoot reads the readable output, so minify in a second pass.
  await wrapInBoot(join(SERVER, "app.js"), `file://${APP_ROOT}/app.js`);
  if (minify) {
    await bundle(join(SERVER, "app.js"), "app.js", {
      external: [...external, "node:*"],
      minify,
    });
  }
  await bundle(join(SRC, "index.ts"), "index.js", {
    external: ["./app.js", "./vfs.js"],
    minify,
  });
}

const command = Deno.args[0];
if (command === "init") {
  await init();
} else if (command === "build") {
  await build();
} else if (command === "dev") {
  await run("npx", ["-y", "wrangler@4", "dev", ...Deno.args.slice(1)]);
} else {
  fail("usage: workerd <init|build|dev> [--no-minify]");
}
