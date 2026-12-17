import type { JSONSchema7 } from "../deps.ts";

const extraAdminDomains = typeof Deno !== "undefined"
  ? (Deno.env.get("ADMIN_DOMAINS")
    ?.split(",")
    .map((d) => d.trim())
    .filter(Boolean)
    .flatMap((d) => {
      try {
        return [new URL(d).origin];
      } catch {
        console.warn(`[admin] Skipping invalid ADMIN_DOMAINS entry: "${d}"`);
        return [];
      }
    }) ?? [])
  : [];

export const adminDomains = [
  "https://admin.deco.cx",
  "https://admin-cx.deco.page",
  "https://deco.chat",
  "https://admin.decocms.com",
  "https://decocms.com",
  "https://studio.decocms.com",
  ...extraAdminDomains,
];
export const landingPageDomain = ["https://deco.cx", "https://www.deco.cx"];

/**
 * Reads a comma-separated list of origins. Each entry is normalized to the form
 * the browser reports in `event.origin` (lowercase, no path or trailing slash).
 * Entries that are not http(s) URLs are dropped.
 */
export const parseOrigins = (value?: string): string[] =>
  (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)
    .flatMap((entry) => {
      try {
        const { protocol, origin } = new URL(entry);
        if (protocol === "http:" || protocol === "https:") {
          return [origin];
        }
      } catch {
        // not a URL
      }
      console.warn(
        `[admin] Skipping invalid DECO_EDITOR_TRUSTED_ORIGINS entry: "${entry}"`,
      );
      return [];
    });

/**
 * Origins whose window may run scripts on a rendered page (`editor::inject`).
 * Kept apart from `adminDomains`, which only says who may frame a page and
 * call it cross-origin: being allowed to frame a page must not mean being
 * allowed to run code on it. Other editors (self-hosted, a preview build, or a
 * local one editing a deployed site) are added per site with a comma-separated
 * `DECO_EDITOR_TRUSTED_ORIGINS`.
 */
export const editorOrigins: string[] = [
  "https://studio.decocms.com",
  "https://studio-stg.decocms.com",
  ...parseOrigins(
    typeof Deno !== "undefined"
      ? Deno.env.get("DECO_EDITOR_TRUSTED_ORIGINS")
      : undefined,
  ),
];

export const isAdmin = (url: string): boolean => {
  try {
    const urlObj = new URL(url.startsWith("http") ? url : `https://${url}`);
    if (adminDomains.includes(urlObj.origin)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

export const isAdminOrLocalhost = (req: Request): boolean => {
  const referer = req.headers.get("origin") ?? req.headers.get("referer");
  const isOnAdmin = referer && isAdmin(referer);
  const url = new URL(req.url);
  const isLocalhost = ["localhost", "127.0.0.1"].includes(url.hostname);
  return isOnAdmin || isLocalhost;
};

export const adminUrlFor = (
  pageId: string | number,
  siteId: number,
): string => {
  return `${adminDomains[0]}/admin/${siteId}/pages/${pageId}?sort=asc`;
};

export const resolvable = (ref: string, id: string): JSONSchema7 => {
  return {
    title: `#${ref}@${id}`,
    type: "object",
    required: ["__resolveType"],
    properties: {
      __resolveType: {
        type: "string",
        enum: [id],
        default: id,
      },
    },
  };
};
