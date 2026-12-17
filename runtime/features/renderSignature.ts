import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "../../observability/mod.ts";
import type { RenderSignatureInput } from "./renderSignatureParam.ts";

export {
  RENDER_SIGNATURE_PARAM,
  type RenderSignatureInput,
} from "./renderSignatureParam.ts";

/**
 * Signs the `/deco/render` parameters that decide what the server resolves.
 *
 * `/deco/render` is public: it resolves `props` (optionally rooted at a
 * `resolveChain` into the decofile) and returns HTML. Unsigned, a caller picks
 * any block with `__resolveType` (at the root or nested in props) and hands it
 * any props, so every block's loader runs with input nobody on the server
 * chose.
 *
 * Every legitimate URL is built on the server by `useSection`, so it signs what
 * it built and the route refuses anything else. Only the parameters that pick
 * the block and its props are signed: `href`, `renderSalt`, `partialMode` and
 * `__cb` are left free, as clients and caches rewrite them.
 *
 * Key: derived from the site's `DECO_CRYPTO_KEY` (never used as is). Without
 * it there is no signing at all: a per-process key differs across pods and
 * restarts, so it could not verify anything and would only split the CDN cache
 * of every lazy-section URL.
 *
 * Mode (`DECO_RENDER_SIGNATURE`), with a key:
 * - `report` (default): unsigned or tampered requests are logged and still
 *   rendered. Pages the CDN cached before the upgrade carry unsigned URLs, so
 *   this is what a site rolls out with.
 * - `enforce`: they get a 403. Opt in once the `report` warnings are gone.
 * - `off`: no signing and no check.
 */

export type RenderSignatureMode = "enforce" | "report" | "off";

export type RenderSignatureCheck =
  | { ok: true }
  | { ok: false; reason: "missing" | "invalid" };

export interface RenderSigner {
  /** `off` whenever there is no key. */
  readonly mode: RenderSignatureMode;
  /** `undefined` when the mode is `off`: the URL then carries no signature. */
  sign(input: RenderSignatureInput): string | undefined;
  verify(
    input: RenderSignatureInput,
    signature: string | null | undefined,
  ): RenderSignatureCheck;
}

const CRYPTO_KEY_ENV = "DECO_CRYPTO_KEY";
const MODE_ENV = "DECO_RENDER_SIGNATURE";
// Domain separation: the signing key never equals DECO_CRYPTO_KEY itself.
const KEY_INFO = "deco:render-signature:v1";

const MODES: ReadonlySet<string> = new Set(["enforce", "report", "off"]);

// Length-prefixed so no value can shift into its neighbour's field.
const canonical = (
  { props, resolveChain, pathTemplate }: RenderSignatureInput,
) =>
  ["v1", pathTemplate, props, resolveChain ?? ""]
    .map((value) => `${value.length}:${value}`)
    .join("|");

export const createRenderSigner = (
  { secret, mode }: { secret?: string; mode?: string } = {},
): RenderSigner => {
  const key = secret
    ? createHmac("sha256", secret).update(KEY_INFO).digest()
    : undefined;
  const resolvedMode: RenderSignatureMode = !key
    ? "off"
    : mode && MODES.has(mode)
    ? mode as RenderSignatureMode
    : "report";

  const hmac = (input: RenderSignatureInput) =>
    createHmac("sha256", key!).update(canonical(input)).digest("base64url");

  return {
    mode: resolvedMode,
    sign: (input) => resolvedMode === "off" ? undefined : hmac(input),
    verify: (input, signature) => {
      if (resolvedMode === "off") return { ok: true };
      if (!signature) return { ok: false, reason: "missing" };
      const expected = new TextEncoder().encode(hmac(input));
      const actual = new TextEncoder().encode(signature);
      if (
        expected.length !== actual.length || !timingSafeEqual(expected, actual)
      ) {
        return { ok: false, reason: "invalid" };
      }
      return { ok: true };
    },
  };
};

let signer: RenderSigner | undefined;

/** The process-wide signer, configured from the environment on first use. */
export const renderSigner = (): RenderSigner => {
  if (signer) return signer;
  const mode = Deno.env.get(MODE_ENV);
  signer = createRenderSigner({ secret: Deno.env.get(CRYPTO_KEY_ENV), mode });
  if (signer.mode === "off" && mode && mode !== "off") {
    logger.warn(
      `${MODE_ENV}=${mode} needs ${CRYPTO_KEY_ENV}; /deco/render signatures are off`,
    );
  }
  return signer;
};
