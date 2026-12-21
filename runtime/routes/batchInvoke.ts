// deno-lint-ignore-file no-explicit-any

import { isAdminOrLocalhost } from "../../utils/admin.ts";
import { allowCorsFor, bodyFromUrl } from "../../utils/http.ts";

import { invokeToHttpResponse } from "../../utils/invoke.ts";
import { createHandler } from "../middleware.ts";

export const handler = createHandler(async (
  ctx,
): Promise<Response> => {
  const data = ctx.req.raw.method === "POST"
    ? await ctx.req.raw.json()
    : bodyFromUrl("body", ctx.var.url); // TODO(mcandeia) check if ctx.url can be used here

  const result = await ctx.var.deco.batchInvoke(
    data as Record<string, any>,
    ctx.var,
  );

  const response = invokeToHttpResponse(ctx.req.raw, result);

  if (isAdminOrLocalhost(ctx.req.raw)) {
    Object.entries(allowCorsFor(ctx.req.raw)).map(
      ([name, value]) => {
        response.headers.set(name, value);
      },
    );
  }

  return response;
});
