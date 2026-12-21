import PreviewNotAvailable from "../../components/PreviewNotAvailable.tsx";
import { type DotNestedKeys, pickPaths } from "../../utils/object.ts";
import type { ResolveOptions } from "../core/mod.ts";
import { notFound } from "../errors.ts";
import {
  type BaseContext,
  type FieldResolver,
  isResolvable,
  type Resolvable,
  type ResolveFunc,
  type Resolver,
  type ResolverMap,
} from "../core/resolver.ts";

export const PREVIEW_PREFIX_KEY = "Preview@";
export const INVOKE_PREFIX_KEY = "Invoke@";

const MAX_SELECT_BLOCK_DEPTH = 10;
// deno-lint-ignore no-explicit-any
export interface BlockInvocation<TProps = any> {
  block: string;
  props: TProps;
  source?: "internal" | "external";
}

/**
 * Block types an external caller (`/live/invoke`, `/deco/invoke`) may invoke.
 * Anything else (apps, sections, pages, handlers, flags, the release itself
 * via `state`/`resolvables`/`resolvers`) would serialize site config to an
 * anonymous caller.
 */
const EXTERNALLY_INVOKABLE_TYPES = new Set(["loaders", "actions", "functions"]);

/**
 * Follows saved-block references (`resolvables[x].__resolveType`) until it
 * reaches a resolver, so a saved block is typed by the module it instantiates.
 * Saved blocks win over resolvers of the same name, as in `resolveWithType`.
 */
const resolverFor = (
  resolveType: string,
  { resolvers, resolvables }: Pick<BaseContext, "resolvers" | "resolvables">,
): Resolver | undefined => {
  let current = resolveType;
  for (let i = 0; i < MAX_SELECT_BLOCK_DEPTH; i++) {
    if (!(current in resolvables)) {
      return resolvers[current];
    }
    const resolvable = resolvables[current];
    if (!isResolvable(resolvable)) {
      return undefined;
    }
    current = resolvable.__resolveType;
  }
  return undefined;
};

/**
 * Engine built-ins an external caller may name inside invoke props: they only
 * shape the data they are given. The others run a block they take by name
 * (`invoke`, `preview`) or hand out the decofile (`state`, `resolvables`, ...).
 */
const EXTERNALLY_RESOLVABLE_BUILTINS = new Set([
  "resolved",
  "selectKeys",
  "mergeProps",
]);

/**
 * Whether an external caller may put `resolveType` in the props of an invoke.
 * The engine resolves those before the invoked block runs, so the `invoke`
 * resolver's own check never sees them, and a nested section would run its
 * loader with the caller's props. Anything but a string is refused: the
 * engine would still look it up (`["x"]` finds "x").
 */
export const isExternallyResolvable = (
  resolveType: unknown,
  ctx: Pick<BaseContext, "resolvers" | "resolvables">,
): boolean => {
  if (typeof resolveType !== "string") return false;
  const resolver = resolverFor(resolveType, ctx);
  if (!resolver) return false;
  if (resolver.type !== undefined) {
    return EXTERNALLY_INVOKABLE_TYPES.has(resolver.type);
  }
  // A built-in, named directly and not through a saved block.
  return EXTERNALLY_RESOLVABLE_BUILTINS.has(resolveType) &&
    resolver === ctx.resolvers[resolveType];
};

function createDeferred<T, R extends { data: T; deferred?: boolean }>(
  props: R,
  resolveFunc: ResolveFunc,
  resolveChain: FieldResolver[],
) {
  const deferred = (
    tCtx: Partial<BaseContext>,
    opts?: Partial<ResolveOptions>,
  ) =>
    typeof props?.data === "object"
      ? resolveFunc(
        props?.data,
        { resolveChain: resolveChain, ...opts ?? {} },
        tCtx ?? {},
      )
      : props?.data;
  deferred._deferred = true;
  deferred.__resolveType = isResolvable(props?.data)
    ? props?.data?.__resolveType
    : undefined;
  return deferred;
}

export default {
  state: function state(_props, { resolvables, resolvers }) {
    return {
      resolvables,
      resolvers,
    };
  },
  resolvables: function resolvables(_props, { resolvables }) {
    return resolvables;
  },
  resolvers: function resolvers(_props, { resolvers }) {
    return resolvers;
  },
  once: function once({ key, func }, { runOnce }) {
    return runOnce(key ?? func.name, func);
  },
  resolveTypeSelector: function resolveTypeSelector(
    { resolveType }: { resolveType: string },
    { resolvables, runOnce },
  ) {
    return runOnce(`resolveTypeSelector_${resolveType}`, () => {
      const blocks: Resolvable[] = Object.values(resolvables).filter((
        resolvable,
      ) =>
        isResolvable<unknown>(resolvable) &&
        resolvable.__resolveType === resolveType
      );

      return blocks;
    });
  },
  blockSelector: function blockSelector(
    { type }: { type: string },
    { resolvables, runOnce, resolvers },
  ) {
    return runOnce(`selector_${type}`, () => {
      const blocks: Record<string, Resolvable> = {};
      for (const [key, value] of Object.entries(resolvables)) {
        if (!isResolvable(value)) {
          continue;
        }
        const resolver = resolverFor(value.__resolveType, {
          resolvers,
          resolvables,
        });
        if (resolver !== undefined && resolver.type === type) {
          blocks[key] = value;
        }
      }
      return blocks;
    });
  },
  selectKeys: function selectKeys<T>(
    { obj, keys }: { obj: T; keys: DotNestedKeys<T>[] },
  ) {
    if (keys?.length > 0) {
      return pickPaths(obj, keys);
    }
    return obj;
  },
  mergeProps: <T>({ props }: { props: Partial<T>[] }) => {
    let result = {};
    for (const prop of props) {
      result = { ...result, ...prop };
    }
    return result;
  },
  resolved: <T, R extends { data: T; deferred?: boolean }>(
    props: R,
    ctx: BaseContext,
  ) => {
    if (props?.deferred && props?.data) {
      const resolveFunc = ctx.resolve;
      const resolveChain = ctx.resolveChain;
      const deferred = createDeferred(props, resolveFunc, resolveChain);
      return deferred;
    }
    return props?.data;
  },
  preview: async (
    { block, props }: BlockInvocation,
    { resolvables, resolvers, resolve },
  ) => {
    const pvResolver = `${PREVIEW_PREFIX_KEY}${block}`;
    const previewResolver = resolvers[pvResolver];
    if (!previewResolver) {
      const resolvable = resolvables[block];
      if (!resolvable) {
        return { Component: PreviewNotAvailable, props: { block } };
      }
      const { __resolveType, ...resolvableProps } = resolvable;
      const resolvablePvResolverKey = `${PREVIEW_PREFIX_KEY}${__resolveType}`;
      if (!resolvers[resolvablePvResolverKey]) {
        return {
          Component: PreviewNotAvailable,
          props: { block: __resolveType },
        };
      }
      const resolvedSavedProps = Object.keys(resolvableProps ?? {}).length > 0
        ? await resolve(resolvableProps)
        : resolvableProps;
      return resolve({
        __resolveType: resolvablePvResolverKey,
        ...(await resolve({
          __resolveType: __resolveType,
          ...resolvedSavedProps,
          ...props,
        }, { propsAreResolved: true })),
      }, { propsAreResolved: true });
    }
    const resolved = await resolve({ __resolveType: block, ...props }, {
      propsAreResolved: true,
    });
    const preview = await resolve({
      __resolveType: pvResolver,
      ...resolved,
    }, { propsAreResolved: true });
    return preview;
  },
  invoke: async function invoke(
    { props, block, source }: BlockInvocation,
    { resolvables, resolvers, resolve, ...ctx },
  ) {
    if (
      source === "external" &&
      !EXTERNALLY_INVOKABLE_TYPES.has(
        resolverFor(block, { resolvers, resolvables })?.type ?? "",
      )
    ) {
      notFound({ message: "block not found", code: "BLOCK_NOT_FOUND" });
    }
    const invokeBlock = `${INVOKE_PREFIX_KEY}${block}`;
    const _invokeResolver = resolvers[invokeBlock];
    const [resolver, __resolveType] = _invokeResolver
      ? [_invokeResolver, invokeBlock]
      : [
        resolvers[block],
        block,
      ];
    if (!resolver) {
      const resolvable = resolvables[block];
      if (!resolvable) {
        return {
          ...props,
          __resolveType: block,
        };
      }
      const { __resolveType, ...savedprops } = resolvable;
      // recursive call
      return await resolve({ ...props, ...savedprops, __resolveType }, {
        resolveChain: [...ctx?.resolveChain ?? [], {
          type: "resolvable",
          value: block,
        }, {
          type: "resolver",
          value: __resolveType,
        }],
      });
    }
    return await resolve({ ...props, __resolveType }, {
      propsAreResolved: true,
      resolveChain: [...ctx?.resolveChain ?? [], {
        type: "resolver",
        value: __resolveType,
      }],
    });
  },
} satisfies ResolverMap<BaseContext>;
