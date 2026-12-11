/**
 * `_headers` for the Workers Static Assets of a deco site.
 *
 * Workers Static Assets answers `static/` before the Worker runs and, without
 * a rule, sends `public, max-age=0, must-revalidate`: the browser revalidates
 * every font, icon and svg on every page view. Behind Cloudflare each of those
 * revalidations is a billable request (Bot Management, Advanced Rate
 * Limiting), cache hit or not. `staticCacheRules` adds a short browser cache
 * with stale-while-revalidate for the asset types that are safe to serve a bit
 * stale. Query strings (`?__frsh_c=`) cannot be matched by `_headers`, so
 * cache-busted URLs get the same value instead of `immutable`.
 */

/** Default `Cache-Control` for plain static files. */
export const DEFAULT_STATIC_CACHE_CONTROL =
  "public, max-age=86400, stale-while-revalidate=604800";

/**
 * Types that are referenced by plain URL and rarely change. Not css/js/html/
 * json/txt/xml: those are coupled to a deploy (or are documents) and stay
 * revalidated.
 */
export const STATIC_CACHE_EXTENSIONS = [
  "woff2",
  "woff",
  "ttf",
  "otf",
  "eot",
  "svg",
  "ico",
  "webmanifest",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
] as const;

/** Workers Static Assets limit on `_headers` rules. */
export const MAX_HEADER_RULES = 100;

/** A rule starts with an unindented URL pattern (comments start with #). */
export const countRules = (headers: string): number =>
  headers.split("\n").filter((line) =>
    line.trim() !== "" && !/^\s/.test(line) && !line.startsWith("#")
  ).length;

/**
 * The default cache rules to append to the site's `_headers` (`siteHeaders`,
 * already merged), or "" when they must not be added:
 *
 * - `value` (env `DECO_STATIC_CACHE_CONTROL`) is `off`, `none` or `false`;
 * - the site's `_headers` already mentions `Cache-Control` (the site decides;
 *   Workers would otherwise join both values);
 * - the rules would not fit in `MAX_HEADER_RULES` (`reserved` is the number of
 *   rules the caller adds afterwards).
 */
export const staticCacheRules = (
  siteHeaders: string,
  value: string | undefined = DEFAULT_STATIC_CACHE_CONTROL,
  reserved = 0,
): string => {
  const cacheControl = value.trim();
  if (
    cacheControl === "" || ["off", "none", "false"].includes(cacheControl)
  ) {
    return "";
  }
  if (/cache-control/i.test(siteHeaders)) return "";
  const rules = STATIC_CACHE_EXTENSIONS.map((ext) =>
    `/*.${ext}\n  Cache-Control: ${cacheControl}\n`
  );
  if (
    countRules(siteHeaders) + reserved + rules.length > MAX_HEADER_RULES
  ) {
    return "";
  }
  return rules.join("\n");
};
