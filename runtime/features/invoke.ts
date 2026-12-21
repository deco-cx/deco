// deno-lint-ignore-file no-explicit-any
import { context } from "../../deco.ts";
import type { BaseContext, Resolvable } from "../../engine/core/resolver.ts";
import { badRequest, HttpError, notFound } from "../../engine/errors.ts";
import { isExternallyResolvable } from "../../engine/manifest/defaults.ts";
import { logger } from "../../observability/mod.ts";
import { payloadForFunc } from "../../utils/invoke.server.ts";
import { findUnsafeKeyError } from "../../utils/object.ts";
import type {
  InvokeFunction,
  InvokePayload,
} from "../../utils/invoke.types.ts";
import type { State } from "../mod.ts";

export const wrapInvokeErr =
  (correlationId: string, path?: string) => (err: any) => {
    // hostile keys are a client error: let createHandler answer 400
    const unsafeKeyErr = findUnsafeKeyError(err);
    if (unsafeKeyErr) {
      throw unsafeKeyErr;
    }
    if (!(err instanceof HttpError)) {
      if (context.isDeploy) {
        logger.error(`invoke error ${path}: ${err?.stack} ${err?.message}`, {
          correlationId,
        });
      } else {
        console.error(`invoke error ${path}`, err);
      }
      throw new HttpError(
        new Response(
          err ? err : JSON.stringify({
            message: "Something went wrong.",
            code: "SWW",
          }),
          {
            status: 500,
            headers: {
              "x-correlation-id": correlationId,
              "content-type": "application/json",
            },
          },
        ),
      );
    }
    throw err;
  };
const isInvokeFunc = (
  p: InvokePayload<any> | InvokeFunction,
): p is InvokeFunction => {
  return (p as InvokeFunction).key !== undefined;
};

/**
 * Converts an invoke payload from an HTTP caller into a resolvable object.
 * Marked `external` so the `invoke` resolver only runs loaders and actions.
 *
 * @param {InvokePayload<any>} p - The invoke payload.
 * @returns {Resolvable} The resolvable object.
 */
export const payloadToResolvable = (
  p: InvokePayload<any>,
): Resolvable => {
  if (isInvokeFunc(p)) {
    return payloadForFunc(p, "external");
  }

  const resolvable: Resolvable = {};
  for (const [prop, invoke] of Object.entries(p)) {
    resolvable[prop] = payloadToResolvable(invoke);
  }
  return resolvable;
};

const MAX_PAYLOAD_DEPTH = 64;

/**
 * Invoke payloads come from the request, and the engine resolves every
 * `__resolveType` nested in their props before the invoked block runs, so the
 * `invoke` resolver's own check (`source: "external"`) comes too late for
 * them. Refuse any that names something an external caller may not run (see
 * isExternallyResolvable), with the same 404 as that check.
 */
const assertExternallyResolvable = async (
  payload: unknown,
  state: State<any>,
): Promise<void> => {
  const resolveTypes = new Set<unknown>();
  const walk = (value: unknown, depth: number) => {
    if (value === null || typeof value !== "object") return;
    if (depth > MAX_PAYLOAD_DEPTH) {
      badRequest({ message: "invoke props too deep", code: "PROPS_TOO_DEEP" });
    }
    for (const [key, item] of Object.entries(value)) {
      // Whatever its value: the engine looks up non-strings too.
      if (key === "__resolveType") resolveTypes.add(item);
      else walk(item, depth + 1);
    }
  };
  walk(payload, 0);
  if (resolveTypes.size === 0) return;

  // This request's resolvers and decofile, as the engine will use them.
  const ctx = await state.resolve<
    Pick<BaseContext, "resolvers" | "resolvables">
  >("state");
  for (const resolveType of resolveTypes) {
    if (!isExternallyResolvable(resolveType, ctx)) {
      notFound({ message: "block not found", code: "BLOCK_NOT_FOUND" });
    }
  }
};

/**
 * Invokes multiple payloads in a batch.
 *
 * @param {InvokePayload<any>} payload - The batch payload containing invocations.
 * @param {State<any>} state - The application state.
 * @returns {Promise<any>} Promise resolving to the result of the batch invocation.
 */
export const batchInvoke = async (
  payload: InvokePayload<any>,
  state: State<any>,
): Promise<any> => {
  await assertExternallyResolvable(payload, state);
  return await state.resolve(
    payloadToResolvable(payload),
    {
      resolveChain: [{ type: "resolver", value: "invoke" }],
    },
  ).catch(wrapInvokeErr(state.correlationId ?? crypto.randomUUID()));
};

/**
 * Invokes a function within the application state.
 *
 * @param {InvokeFunction["key"]} key - The key of the function to invoke.
 * @param {InvokeFunction["props"]} props - Props to be passed to the function.
 * @param {InvokeFunction["select"]} select - The selection path for the function.
 * @param {State<any>} state - The application state.
 * @returns {Promise<any>} Promise resolving to the result of the invocation.
 */
export const invoke = async (
  key: InvokeFunction["key"],
  props: InvokeFunction["props"],
  select: InvokeFunction["select"],
  state: State<any>,
): Promise<any> => {
  const invokeFunc = {
    key,
    props,
    select,
  };
  await assertExternallyResolvable(props, state);

  return await state.resolve(payloadToResolvable(invokeFunc), {
    resolveChain: [{ type: "resolver", value: "invoke" }],
  }).catch(
    wrapInvokeErr(state.correlationId ?? crypto.randomUUID(), key),
  );
};
