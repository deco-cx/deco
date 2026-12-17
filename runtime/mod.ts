// deno-lint-ignore-file no-explicit-any
import { join, toFileUrl } from "@std/path";
import type { ImportMap } from "../blocks/mod.ts";
import type { RequestState } from "../blocks/utils.tsx";
import { buildImportMap } from "../blocks/utils.tsx";
import type { DecoContext } from "../deco.ts";
import { Context } from "../deco.ts";
import { context as otelContext } from "../deps.ts";
import type { BaseContext } from "../engine/core/resolver.ts";
import {
  type DecofileProvider,
  getProvider,
} from "../engine/decofile/provider.ts";
import {
  applyDraftCookie,
  DRAFT_QUERY_PARAM,
  draftPointerFromRequest,
  resolveDraftForRequest,
  setDecoSiteHost,
} from "../engine/decofile/draft.ts";
import { fromJSON } from "../engine/decofile/fetcher.ts";
import { DRAFT_PREVIEW_KEY } from "./draftBadge.ts";
import { siteNameFromEnv } from "../engine/manifest/manifest.ts";
import { randomSiteName } from "../engine/manifest/utils.ts";
import { newContext, type PreactComponent, type Resolvable } from "../mod.ts";
import { observe } from "../observability/observe.ts";
import { tracer } from "../observability/otel/config.ts";
import {
  REQUEST_CONTEXT_KEY,
  STATE_CONTEXT_KEY,
} from "../observability/otel/context.ts";
import type { AppManifest, DecoSiteState, DecoState } from "../types.ts";
import { defaultHeaders, forceHttps } from "../utils/http.ts";
import { buildInvokeFunc } from "../utils/invoke.server.ts";
import { createServerTimings } from "../utils/timings.ts";
import { vary } from "../utils/vary.ts";
import type { ContextRenderer } from "./deps.ts";
import { batchInvoke, invoke } from "./features/invoke.ts";
import {
  type GetMetaOpts,
  meta,
  type VersionedMetaInfo,
} from "./features/meta.ts";
import { preview } from "./features/preview.tsx";
import {
  type Options,
  render,
  type RenderResponse,
} from "./features/render.tsx";
import {
  type RenderSignatureInput,
  renderSigner,
} from "./features/renderSignature.ts";
import { styles } from "./features/styles.css.ts";
import { type Bindings, handlerFor } from "./handler.tsx";
export { buildImportMap };
export type { ImportMap };
export interface PageParams<TData = any> {
  data: TData;
  url: URL;
  params: Record<string, string>;
}

// TODO is DecoSiteState needed? remove it asap
export type State<
  TAppManifest extends AppManifest = AppManifest,
  TConfig = any,
> = DecoState<TConfig, DecoSiteState, TAppManifest> & RequestState;

export interface DecoOptions<TAppManifest extends AppManifest = AppManifest> {
  site?: string;
  namespace?: string;
  importMap?: ImportMap;
  manifest?: TAppManifest;
  decofile?: DecofileProvider;
  bindings?: Bindings<TAppManifest>;

  visibilityOverrides?: DecoContext<TAppManifest>["visibilityOverrides"];
}

const NOOP_CALL = () => {};

/** `SITE_MODULES_KEY` in scripts/workerd_rewrite.ts: the site modules a Worker
 *  bundle carries, by path from the site root. Copied, not imported: that module
 *  is build tooling. */
const SITE_MODULES = Symbol.for("deco.workerd.siteModules");

/** The site's manifest.gen.ts: from the bundle on a Cloudflare Worker, which has
 *  no file to import, else from the working directory. */
const siteManifest = () =>
  (globalThis as unknown as Record<
    symbol,
    Record<string, { default: any }> | undefined
  >)[SITE_MODULES]?.["/manifest.gen.ts"] ??
    import(toFileUrl(join(Deno.cwd(), "manifest.gen.ts")).href);

export class Deco<TAppManifest extends AppManifest = AppManifest> {
  private _handler: ReturnType<typeof handlerFor> | null = null;
  private constructor(
    public site: string,
    public ctx: DecoContext<TAppManifest>,
    public bindings?: Bindings<TAppManifest>,
  ) {}

  static async init<TAppManifest extends AppManifest = AppManifest>(
    opts?: DecoOptions<TAppManifest>,
  ): Promise<Deco<TAppManifest>> {
    const resolvedSite = opts?.site ?? siteNameFromEnv();
    const site = resolvedSite ?? randomSiteName();
    // Allow drafts to preview on the deco-hosted `<site>.deco.site` domain out
    // of the box. Skipped for the random dev fallback (an unnamed site is not a
    // preview host); a custom production domain is never inferred.
    setDecoSiteHost(resolvedSite);
    const decofile = opts?.decofile ?? (await getProvider());
    const manifest = opts?.manifest ?? (await siteManifest()).default;
    const decoContext = await Promise.resolve(manifest).then((m) =>
      newContext(
        m,
        opts?.importMap,
        decofile,
        crypto.randomUUID(),
        site,
        opts?.namespace,
        opts?.visibilityOverrides,
      )
    );
    Context.setDefault(decoContext);
    return new Deco<TAppManifest>(site, decoContext, opts?.bindings);
  }

  meta(opts?: GetMetaOpts): Promise<VersionedMetaInfo | undefined> {
    return meta(this.ctx, opts);
  }

  get handler(): (
    req: Request,
    bindings?:
      | { RENDER_FN?: ContextRenderer | undefined; GLOBALS?: unknown }
      | undefined,
  ) => Response | Promise<Response> {
    return (this._handler ??= handlerFor(this));
  }
  get fetch(): (req: Request) => Response | Promise<Response> {
    return (req: Request) => this.handler(req);
  }

  async resolve<T, TContext extends BaseContext>(
    resolvable: string | Resolvable<T>,
    ctx?: Omit<TContext, keyof BaseContext>,
  ): Promise<T> {
    const { resolver } = await this.ctx.runtime!;
    return resolver.resolve(resolvable, ctx ?? {});
  }

  styles(...args: Parameters<typeof styles>): Promise<string> {
    return styles(...args);
  }

  async preview(
    req: Request,
    previewUrl: string,
    props: unknown,
    ctx?: State<TAppManifest>,
  ): Promise<PreactComponent<unknown>> {
    return preview(
      req,
      previewUrl,
      props,
      ctx ??
        (await this.prepareState({ req: { raw: req, param: () => ({}) } })),
    );
  }

  async render(
    req: Request,
    opts: Options,
    state?: State<TAppManifest>,
  ): Promise<RenderResponse> {
    return render(
      req,
      opts,
      state ??
        (await this.prepareState({ req: { raw: req, param: () => ({}) } })),
    );
  }

  /**
   * Signs a `/deco/render` URL built by `useSection` (see renderSignature.ts).
   * `undefined` when signatures are off: the URL then carries none.
   */
  signRender(input: RenderSignatureInput): string | undefined {
    return renderSigner().sign(input);
  }

  invoke(...args: Parameters<typeof invoke>): Promise<unknown> {
    return invoke(...args);
  }

  batchInvoke(...args: Parameters<typeof batchInvoke>): Promise<unknown> {
    return batchInvoke(...args);
  }

  async prepareState<TConfig = any>(
    context: {
      req: { raw: Request; param: () => Record<string, string> };
      base?: unknown;
    },
    {
      enabled,
      correlationId,
    }: {
      enabled: boolean;
      correlationId?: string;
    } = { enabled: false },
  ): Promise<State<TAppManifest, TConfig>> {
    const req = context.req.raw;

    const state = (context.base ?? {}) as State<TAppManifest, TConfig>;
    state.deco = this;
    const t = createServerTimings();
    if (enabled) {
      state.t = t;
      state.debugEnabled = true;
      state.correlationId = correlationId;
    }
    state.monitoring = {
      timings: t,
      metrics: observe,
      tracer,
      context: otelContext
        .active()
        .setValue(REQUEST_CONTEXT_KEY, req)
        .setValue(STATE_CONTEXT_KEY, state),
      logger: enabled ? console : ({
        assert: NOOP_CALL,
        clear: NOOP_CALL,
        count: NOOP_CALL,
        countReset: NOOP_CALL,
        debug: NOOP_CALL,
        dir: NOOP_CALL,
        dirxml: NOOP_CALL,
        error: NOOP_CALL,
        group: NOOP_CALL,
        groupCollapsed: NOOP_CALL,
        groupEnd: NOOP_CALL,
        info: NOOP_CALL,
        log: NOOP_CALL,
        table: NOOP_CALL,
        time: NOOP_CALL,
        timeEnd: NOOP_CALL,
        timeLog: NOOP_CALL,
        timeStamp: NOOP_CALL,
        trace: NOOP_CALL,
        warn: NOOP_CALL,
      } as Console),
    };

    const liveContext = this.ctx;
    const request = forceHttps(req);

    state.release = liveContext.release!;
    const response = {
      headers: new Headers(defaultHeaders),
      status: undefined,
    };
    state.url = new URL(request.url);
    state.response = response;
    state.bag = new WeakMap();
    state.vary = vary();
    state.flags = [];
    state.dirty = false;
    state.site = {
      id: this.ctx.siteId ?? 0,
      name: this.ctx.site,
    };
    state.global = state;
    const { resolver } = await this.ctx.runtime!;

    // --- Fast Preview: request-scoped draft snapshot ---------------------
    // If this request carries a valid `?__draft=` pointer (or the cookie that
    // carries it across navigation) from an allowed host, pull the draft
    // decofile from Studio's decofile API and render THIS request against it,
    // instead of the published release. Replacing the release wholesale gives
    // snapshot semantics for free: a block the draft omits is gone, not
    // resurrected by the base. Inert (no network, no allocation) on any
    // request without a pointer or on a non-preview host.
    let activeResolver = resolver;
    const draftDecofile = await resolveDraftForRequest(request, {
      allowLocalApi: this.ctx.platform === "localhost",
    }).catch(() => null);
    if (draftDecofile) {
      const draftProvider = fromJSON(draftDecofile);
      state.release = draftProvider;
      activeResolver = resolver.with({ release: draftProvider });
      // A draft shares the published URL — it must never be cached or indexed.
      // `shouldCache = false` drives the framework's cache decision to
      // `no-store` (see applyPageCacheDecision); noindex keeps a leaked draft
      // out of search results.
      state.vary.shouldCache = false;
      response.headers.set("x-robots-tag", "noindex, nofollow");
      // Carry the active pointer to the middleware so it can inject the draft
      // badge into the HTML response. Bag, not a header: the pointer stays
      // server-side (the cookie is HttpOnly) and never touches the wire except
      // inside the badge's own copy-link handler.
      const activePointer = draftPointerFromRequest(request);
      if (activePointer) state.bag.set(DRAFT_PREVIEW_KEY, activePointer);
    }
    // Persist the pointer into a cookie so client-fetched sections
    // (`/deco/render`, `/deco/invoke`) carry the same draft; `off` clears it.
    // Only relevant when a `?__draft=` param is present — skip the work (and a
    // second URL parse) for the vast majority of requests that have none.
    if (state.url.searchParams.has(DRAFT_QUERY_PARAM)) {
      applyDraftCookie(request, response.headers);
    }

    const ctxResolver = activeResolver
      .resolverFor(
        {
          context: new Proxy(context, {
            get(target, prop, recv) {
              if (prop === "state") {
                return state;
              }
              if (prop === "params") {
                return context.req.param();
              }
              return Reflect.get(target, prop, recv);
            },
          }),
          request,
        },
        {
          monitoring: state.monitoring,
        },
      )
      .bind(activeResolver);

    state.resolve = ctxResolver;
    state.invoke = buildInvokeFunc(
      ctxResolver,
      {},
      {
        isInvoke: true,
      },
    );

    return state;
  }
}

export type { PageData } from "./deps.ts";
export { DECO_SEGMENT, type DecoMiddlewareContext } from "./middleware.ts";

export { usePageContext, useRouterContext } from "./routes/entrypoint.tsx";
