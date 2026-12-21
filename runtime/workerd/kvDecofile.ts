/**
 * Fast deploy on Cloudflare Workers: the decofile from Cloudflare KV.
 *
 * The Worker build embeds `.deco/blocks`, so without this every content change
 * needs a new build. With a `DECO_KV` binding and `DECO_FAST_DEPLOY=1`, the
 * Worker reads its content from KV instead, under the same keys the TanStack
 * sites use (written by `deco-sync-blocks-to-kv`, @decocms/blocks-cli):
 *
 *   decofile:<id>          the decofile (id = the commit the Worker was built from)
 *   index:revision:<id>    its revision, checked every POLL_INTERVAL_MS
 *   redirect:<id>:<path>   one exact redirect each, outside the decofile
 *   index:redirects:<id>   hashes of the paths that have one
 *
 * The builder writes `decofile:<sha>` before deploying; a content-only push
 * rewrites the live id's keys and the Worker swaps the new decofile in on its
 * next poll. When KV has nothing for this id, or can't be read, the embedded
 * decofile is served, as without fast deploy.
 *
 * KV bills every read, so the isolates of a data center share them
 * (sharedRead.ts): the revision, the redirect index and the decofile itself.
 *
 * Evaluated with the Worker entry, before deco boots: only type imports from
 * deco here.
 */
import type {
  Decofile,
  DecofileProvider,
  ExactRedirect,
  OnChangeCallback,
} from "../../engine/decofile/provider.ts";
import { waitUntil } from "./context.ts";
import { type SharedOwner, sharedReads } from "./sharedRead.ts";

/** How often (ms) an isolate looks for a new revision: at its data center's copy
 *  of `index:revision:<id>`, which is not a KV read. */
export const POLL_INTERVAL_MS = 10_000;
/** How long (ms) a data center uses one KV read of the revision. */
export const REVISION_TTL_MS = 20_000;
/** At most one KV read of the revision per isolate in this long (ms), which is
 *  how an isolate polls when there is no copy to share. */
export const KV_READ_INTERVAL_MS = 30_000;
/** `cacheTtl` (s) of the polled keys: KV's minimum (its default is 60). With it
 *  a publish shows within 60 s: 30 + REVISION_TTL_MS + POLL_INTERVAL_MS, or
 *  30 + KV_READ_INTERVAL_MS when nothing is shared. */
const POLL_CACHE_TTL_S = 30;
/** A late copy is at most about a minute old: more publishes don't fit in it. */
const MAX_LEFT_REVISIONS = 20;
/** How long (ms) the other requests keep the old redirect index while one reads
 *  the new one. Past it, that request is taken for dead. */
const REDIRECT_INDEX_CLAIM_MS = 5_000;
/** How long (ms) an isolate keeps the redirect index before looking at its data
 *  center's copy, which lives REDIRECT_TTL_MS. */
export const REDIRECT_INDEX_MEMO_MS = 30_000;
/** How long (ms) an isolate trusts a redirect lookup, hit or miss. A redirect
 *  edit doesn't change the decofile revision, so this is its propagation delay. */
export const REDIRECT_TTL_MS = 60_000;
/** Bounded: a crawler walking unique URLs must not grow the isolate. */
const REDIRECT_CACHE_MAX = 2_000;

/** Cloudflare KV's key size limit. */
const MAX_KV_KEY_BYTES = 512;
const utf8 = new TextEncoder();

/**
 * The revision of a stored snapshot: `djb2Hex` from @decocms/blocks
 * (sdk/djb2.ts), which the writer stores as `index:revision:<id>` for exactly
 * these bytes. Copied byte for byte; change it only together with that one.
 */
export const revisionOf = (snapshot: string): string =>
  djb2(snapshot).toString(36);

/** Also the hash `index:redirects:<id>` holds for a normalized path. */
const djb2 = (text: string): number => {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
};

/** The stored index; `null` (look every path up) when missing or malformed. */
const parseRedirectIndex = (raw: string | null): Set<number> | null => {
  try {
    const hashes = raw === null ? null : JSON.parse(raw);
    return Array.isArray(hashes) && hashes.every(Number.isInteger)
      ? new Set<number>(hashes)
      : null;
  } catch {
    return null;
  }
};

/** The part of a KV binding this reads. */
export interface KVLike {
  get(key: string, options?: { cacheTtl?: number }): Promise<string | null>;
}

/** A value at `redirect:<id>:<path>`: one rule, or several when sources fold
 *  to the same key (case, trailing slash). `from` is the source as written. */
interface StoredRedirect {
  from?: string;
  to: string;
  status: 301 | 307;
  discardQueryParameters?: boolean;
}

/**
 * The KV key of a redirect source. Copied from `normalizePath` in
 * @decocms/blocks (sdk/redirects.ts), which writes the keys: both sides must
 * agree byte for byte, so change it only together with that one.
 */
export const normalizePath = (path: string): string => {
  let p = path.trim();
  if (p.startsWith("http://") || p.startsWith("https://")) {
    try {
      p = new URL(p).pathname;
    } catch {
      const slashIdx = p.indexOf("/", p.indexOf("//") + 2);
      p = slashIdx >= 0 ? p.slice(slashIdx) : p;
    }
  }
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p.toLowerCase();
};

/**
 * The rule for `pathname` in a stored value. Fresh matched an exact redirect
 * against the request path byte for byte (`hrefRoutes` in the website app's
 * router), so the key only narrows the candidates and `from` decides. The last
 * rule wins, as a later block did in Fresh's route map.
 */
export const selectRedirect = (
  value: StoredRedirect | StoredRedirect[],
  pathname: string,
): ExactRedirect | null => {
  const rules = Array.isArray(value) ? value : [value];
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if ((rule.from ?? pathname) !== pathname) continue;
    return {
      to: rule.to,
      type: rule.status === 301 ? "permanent" : "temporary",
      ...(rule.discardQueryParameters ? { discardQueryParameters: true } : {}),
    };
  }
  return null;
};

export interface KVDecofileOptions {
  kv: KVLike;
  /** The commit the Worker was built from (`BUILD_HASH`). */
  deploymentId: string;
  /** The embedded decofile, served when KV has none. */
  fallback: DecofileProvider;
  /** Whose copies these are. Without it nothing is shared. */
  owner?: SharedOwner;
  now?: () => number;
}

export interface KVDecofileProvider extends DecofileProvider {
  /** The revision of the decofile read from KV, once one was. */
  kvRevision(): string | undefined;
}

export function kvDecofileProvider(
  { kv, deploymentId: id, fallback, owner, now = Date.now }: KVDecofileOptions,
): KVDecofileProvider {
  const callbacks = new Set<OnChangeCallback>();
  let current: { state: Decofile; revision: string } | null = null;
  let loaded: Promise<void> | undefined;
  let lastPoll = 0;
  let revisionReadAt = -Infinity;
  /** A revision KV announced whose decofile hasn't shown up yet. */
  let pending: { revision: string; triedAt: number } | undefined;
  /** Revisions this isolate has served and left, or that KV contradicted,
   *  newest last: a shared copy of these may be late. */
  const left: string[] = [];
  const leave = (revision: string) => {
    if (left.includes(revision)) return;
    left.push(revision);
    if (left.length > MAX_LEFT_REVISIONS) left.shift();
  };
  /** `hashes` is null when the deployment has no index (synced before the key
   *  existed): then every path is looked up by key. */
  let redirectIndex: {
    hashes: Set<number> | null;
    expiresAt: number;
    /** When this isolate itself last read it from KV. */
    readAt: number;
    claimedUntil: number;
  } | undefined;
  const shared = sharedReads({ owner, hash: revisionOf, waitUntil, now });
  const redirects = new Map<
    string,
    { value: StoredRedirect | StoredRedirect[] | null; expiresAt: number }
  >();

  // The revision is hashed from the bytes actually read, never taken from the
  // `index:revision` key: KV caches each key separately per data center, so a
  // fresh revision can come back next to a stale cached snapshot, and pairing
  // them would pin the old content under the new revision (and seed the page
  // cache with it).
  // `announced` only says which copy to look for first.
  const read = async (
    announced?: string | null,
    options?: { cacheTtl: number },
  ) => {
    const copy = announced &&
      await shared.readSnapshot(`decofile:${id}`, announced);
    if (copy) {
      return { state: JSON.parse(copy) as Decofile, revision: announced };
    }
    const snapshot = await kv.get(`decofile:${id}`, options);
    if (!snapshot) return null;
    const state = JSON.parse(snapshot) as Decofile;
    const revision = revisionOf(snapshot);
    waitUntil(shared.writeSnapshot(`decofile:${id}`, revision, snapshot));
    return { state, revision };
  };

  const readRevision = async (allowLoad: boolean) =>
    (await shared.read({
      key: `index:revision:${id}`,
      ttlMs: REVISION_TTL_MS,
      allowLoad,
      load: () => {
        revisionReadAt = now();
        return kv.get(`index:revision:${id}`, { cacheTtl: POLL_CACHE_TTL_S });
      },
    }))?.value;

  // Worth a read at boot only to find a copy of the decofile.
  const firstRead = async () =>
    read(
      shared.enabled() ? await readRevision(true).catch(() => null) : null,
    );

  /** Whether `path` may have a redirect of its own. Only finished values are
   *  kept: a request never waits on another's read. */
  const mayRedirect = async (path: string): Promise<boolean> => {
    const t = now();
    const known = redirectIndex;
    let hashes = known?.hashes ?? null;
    if (!known || t >= known.expiresAt) {
      const due = !known || t - known.readAt >= REDIRECT_TTL_MS;
      // After an idle gap the old index is too old to serve meanwhile.
      const claimed = known && due && t < known.claimedUntil &&
        t - known.expiresAt < REDIRECT_INDEX_MEMO_MS;
      if (!claimed) hashes = await refreshRedirectIndex(t, due);
    }
    return hashes?.has(djb2(path)) ?? true;
  };

  const refreshRedirectIndex = async (t: number, due: boolean) => {
    const known = redirectIndex;
    if (known && due) known.claimedUntil = t + REDIRECT_INDEX_CLAIM_MS;
    let readAt = known?.readAt ?? -Infinity;
    const read = await shared.read({
      key: `index:redirects:${id}`,
      ttlMs: REDIRECT_TTL_MS,
      allowLoad: due,
      load: () => {
        readAt = t;
        return kv.get(`index:redirects:${id}`, { cacheTtl: POLL_CACHE_TTL_S });
      },
    }).catch((err) => {
      // Keep what there is for a moment (paths are looked up by key when there
      // is no index), not a failed read per request.
      redirectIndex ??= {
        hashes: null,
        readAt: -Infinity,
        expiresAt: 0,
        claimedUntil: 0,
      };
      redirectIndex.expiresAt = Math.max(
        redirectIndex.expiresAt,
        t + REDIRECT_INDEX_CLAIM_MS,
      );
      throw err;
    });
    // No copy, and this isolate read KV less than a TTL ago: keep what it has.
    if (!read && known) {
      known.expiresAt = known.readAt + REDIRECT_TTL_MS;
      return known.hashes;
    }
    const hashes = parseRedirectIndex(read?.value ?? null);
    redirectIndex = {
      hashes,
      readAt,
      expiresAt: t + REDIRECT_INDEX_MEMO_MS,
      claimedUntil: 0,
    };
    return hashes;
  };

  // The first read happens in deco's boot, inside the boot request.
  const ensureLoaded = () =>
    loaded ??= firstRead().then((value) => {
      current = value;
      if (!value) {
        console.warn(
          `[deco/kv] decofile:${id} not in KV, serving the embedded decofile`,
        );
      }
    }).catch((err) => {
      console.error(
        `[deco/kv] reading decofile:${id} failed, serving the embedded decofile`,
        err,
      );
    });

  // Fire and forget, kept alive by the request's waitUntil. The change
  // callbacks reinstall deco's apps; they are awaited here so that work never
  // outlives the request that started it (workerd would cancel it, and a later
  // install waiting on it would hang).
  const maybePoll = () => {
    const t = now();
    if (t - lastPoll < POLL_INTERVAL_MS) return;
    lastPoll = t;
    waitUntil(
      (async () => {
        // The key is only a cheap "something changed" signal.
        const revision = await readRevision(
          t - revisionReadAt >= KV_READ_INTERVAL_MS,
        );
        if (!revision || revision === current?.revision) return;
        // Its decofile was asked for moments ago and wasn't there yet: don't
        // download the same megabytes on every poll.
        if (
          pending?.revision === revision &&
          t - pending.triedAt < KV_READ_INTERVAL_MS
        ) return;
        pending = { revision, triedAt: t };
        // Back to a revision already left: a rollback, or a shared copy that is
        // late. Only KV can tell, so the decofile comes from there.
        const next = await read(left.includes(revision) ? null : revision, {
          cacheTtl: POLL_CACHE_TTL_S,
        });
        // KV holds something else: it is the one to ask about this revision.
        if (next && next.revision !== revision) leave(revision);
        // Still the cached old snapshot: keep polling until it expires.
        if (!next || next.revision === current?.revision) return;
        if (current) leave(current.revision);
        current = next;
        redirects.clear();
        await Promise.all([...callbacks].map((cb) => cb()));
      })().catch((err) => console.error("[deco/kv] poll failed", err)),
    );
  };

  const touch = async () => {
    await ensureLoaded();
    maybePoll();
  };

  return {
    async state(options) {
      await touch();
      return current?.state ?? fallback.state(options);
    },
    async revision() {
      await touch();
      return current ? `kv:${current.revision}` : fallback.revision();
    },
    onChange(callback) {
      callbacks.add(callback);
      return { [Symbol.dispose]: () => callbacks.delete(callback) };
    },
    kvRevision: () => current?.revision,
    // A failure here (KV, a malformed value) must not fail a page that would
    // render: it is no redirect.
    async exactRedirect(pathname) {
      const path = normalizePath(pathname);
      const key = `redirect:${id}:${path}`;
      // Longer than a KV key can be: the writer keeps such rules in the decofile.
      if (utf8.encode(key).length > MAX_KV_KEY_BYTES) return null;
      try {
        const cached = redirects.get(key);
        let value: StoredRedirect | StoredRedirect[] | null;
        if (cached && cached.expiresAt > now()) {
          value = cached.value;
        } else {
          // A failed index read is no index: the path is asked for by key.
          if (!await mayRedirect(path).catch(() => true)) return null;
          const raw = await kv.get(key);
          value = raw ? JSON.parse(raw) : null;
          redirects.delete(key);
          redirects.set(key, { value, expiresAt: now() + REDIRECT_TTL_MS });
          if (redirects.size > REDIRECT_CACHE_MAX) {
            redirects.delete(redirects.keys().next().value!);
          }
        }
        return value ? selectRedirect(value, pathname) : null;
      } catch (err) {
        console.error(`[deco/kv] redirect lookup for ${key} failed`, err);
        return null;
      }
    },
  };
}
