import { type InvocationProxyHandler, newHandler } from "../clients/proxy.ts";
import type { InvocationFunc } from "../clients/withManifest.ts";
import type { ResolveOptions } from "../engine/core/mod.ts";
import type { BlockInvocation } from "../engine/manifest/defaults.ts";
import type { BaseContext, ResolveFunc } from "../engine/core/resolver.ts";
import type { AppManifest } from "../types.ts";
import type { InvocationProxy, InvokeFunction } from "./invoke.types.ts";

const sanitizer = (str: string | `#${string}`) =>
  str.startsWith("#") ? str.substring(1) : str;

export const payloadForFunc = <TManifest extends AppManifest = AppManifest>(
  func: InvokeFunction<TManifest>,
  source?: BlockInvocation["source"],
) => ({
  keys: func.select,
  obj: {
    props: func.props,
    block: sanitizer(func.key),
    source,
    __resolveType: "invoke",
  },
  __resolveType: "selectKeys",
});

export const buildInvokeFunc = <
  TManifest extends AppManifest = AppManifest,
  TContext extends BaseContext = BaseContext,
>(
  resolver: ResolveFunc,
  options?: Partial<ResolveOptions>,
  partialCtx?: Partial<Omit<TContext, keyof BaseContext>>,
):
  & InvocationProxy<
    TManifest
  >
  & InvocationFunc<TManifest> => {
  const invoker = (
    key: string,
    props: unknown,
  ) =>
    resolver<Awaited<ReturnType<InvocationFunc<TManifest>>>>(
      payloadForFunc({ key, props } as InvokeFunction<TManifest>),
      {
        ...options,
        resolveChain: options?.resolveChain ?? [],
      },
      partialCtx,
    );

  return new Proxy<InvocationProxyHandler>(
    invoker as InvocationProxyHandler,
    newHandler<TManifest>(invoker),
  ) as unknown as
    & InvocationProxy<
      TManifest
    >
    & InvocationFunc<TManifest>;
};
