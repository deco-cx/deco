/**
 * Values read from Cloudflare KV, shared by every isolate of a data center
 * through the Cache API. Same idea, names and addresses as @decocms/blocks 7.x
 * (sdk/sharedRead.ts), which the TanStack sites use.
 *
 * KV bills each `get`, `cacheTtl` or not, so a value every isolate polls costs
 * one read per isolate per interval. The Cache API is not billed as KV: the
 * isolate that finds the copy expired reads KV and the others take its answer.
 *
 * Only finished values are shared, never a pending promise: on workerd a
 * promise settles only while the request that created it is alive. Isolates
 * that find the copy expired at the same moment each read KV; that is expected.
 *
 * Workers of different sites can run on one zone, and a zone has one cache. So
 * the address of a copy is an HMAC under a secret of the site: without it a
 * Worker can compute neither the address to read nor the one to write. Without
 * a site name and secret, or a Cache API, nothing is shared.
 *
 * Evaluated with the Worker entry, before deco boots: no imports from deco.
 */

/** How long a request waits for the Cache API before going on without it. */
export const SHARED_CACHE_TIMEOUT_MS = 250;
/** Same, to find and read the decofile's copy (megabytes). */
export const SNAPSHOT_TIMEOUT_MS = 2_000;

/** How long a data center may keep a decofile. It never goes stale (its address
 *  has the revision), so this is only how soon an unused one goes away. */
const SNAPSHOT_MAX_AGE_S = 86_400;
/** Characters encoded at a time when writing the decofile. */
const CHUNK = 256 * 1024;

/** Not a routable host: nothing outside the Worker can read or fill these. */
const KEY_ORIGIN = "https://deco-shared-read.internal/";
const READ_AT_HEADER = "x-deco-read-at";
const MISSING_HEADER = "x-deco-missing";

/** The part of the Cache API this uses. */
export interface CacheLike {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

/** Whose values these are: the site name and a secret only that site has. */
export interface SharedOwner {
  site: string;
  secret: string;
}

const defaultCache = (): CacheLike | undefined =>
  (globalThis as { caches?: { default?: CacheLike } }).caches?.default;

/** What `promise` gives within `ms`. A failure is an answer, with nothing. */
async function bounded<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ inTime: boolean; value?: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ inTime: true, value })),
      new Promise<{ inTime: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ inTime: false }), ms);
      }),
    ]);
  } catch {
    return { inTime: true };
  } finally {
    clearTimeout(timer);
  }
}

async function addressOf(
  { site, secret }: SharedOwner,
  key: string,
): Promise<string> {
  const utf8 = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const name = `deco-shared-read/${
    [site, key].map(encodeURIComponent).join("/")
  }`;
  const mac = await crypto.subtle.sign("HMAC", hmacKey, utf8.encode(name));
  return KEY_ORIGIN +
    Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0"))
      .join("");
}

export interface SharedReadOptions {
  key: string;
  /** How long the data center's copy is used. */
  ttlMs: number;
  /** Reads KV. A throw reaches the caller and is never shared. */
  load: () => Promise<string | null>;
  /** `false`: answer from the shared copy or not at all. */
  allowLoad: boolean;
}

export interface SharedReads {
  /** Whether there is a site name, a secret and a Cache API to share with. */
  enabled(): boolean;
  /** The value, from a copy younger than `ttlMs`, else from `load`.
   *  `undefined` only without a copy and with `allowLoad: false`. */
  read(
    options: SharedReadOptions,
  ): Promise<{ value: string | null } | undefined>;
  /** The text stored for `key` at `revision`, if its hash is that revision. */
  readSnapshot(key: string, revision: string): Promise<string | undefined>;
  /** Keeps `text` for the data center. Never throws. */
  writeSnapshot(key: string, revision: string, text: string): Promise<void>;
}

export function sharedReads(
  { owner, hash, waitUntil, now }: {
    owner?: SharedOwner;
    /** The revision of a decofile's text. */
    hash: (text: string) => string;
    /** Keeps a write alive past the response. */
    waitUntil: (promise: Promise<unknown>) => unknown;
    now: () => number;
  },
): SharedReads {
  // Finished addresses of the polled keys, so a poll doesn't pay the HMAC again.
  const addresses = new Map<string, string>();
  const entryOf = async (key: string, keep = true) => {
    const cache = owner?.site && owner.secret ? defaultCache() : undefined;
    if (!cache || !owner) return undefined;
    const url = addresses.get(key) ?? await addressOf(owner, key);
    if (keep) addresses.set(key, url);
    return { cache, url };
  };
  const snapshotEntry = (key: string, revision: string) =>
    entryOf(`${key}@${revision}`, false);

  return {
    enabled: () =>
      Boolean(owner?.site && owner.secret) && defaultCache() !== undefined,

    async read({ key, ttlMs, load, allowLoad }) {
      const entry = await entryOf(key);
      const copy = entry && await bounded(
        (async () => {
          const hit = await entry.cache.match(entry.url);
          if (!hit) return undefined;
          const text = await hit.text();
          // Checked here too: `max-age` has whole seconds and a zone may
          // rewrite it. A date in the future would stay fresh until it came.
          const age = now() - Number(hit.headers.get(READ_AT_HEADER) ?? NaN);
          if (!(age >= 0 && age < ttlMs)) return undefined;
          return { value: hit.headers.has(MISSING_HEADER) ? null : text };
        })(),
        SHARED_CACHE_TIMEOUT_MS,
      );
      if (copy?.value) return copy.value;
      if (!allowLoad) return undefined;

      // Before the read: the copy is as old as the question, not the answer.
      const readAt = now();
      const value = await load();
      // A cache that just hung is not asked to write.
      if (entry && copy?.inTime) {
        const headers = new Headers({
          "cache-control": `public, max-age=${Math.ceil(ttlMs / 1000)}`,
          [READ_AT_HEADER]: String(readAt),
        });
        if (value === null) headers.set(MISSING_HEADER, "1");
        const write = async () =>
          await entry.cache.put(
            entry.url,
            new Response(value ?? "", { headers }),
          );
        waitUntil(write().catch(() => {}));
      }
      return { value };
    },

    async readSnapshot(key, revision) {
      const entry = await snapshotEntry(key, revision);
      if (!entry) return undefined;
      const { value } = await bounded(
        (async () => await (await entry.cache.match(entry.url))?.text())(),
        SNAPSHOT_TIMEOUT_MS,
      );
      // A truncated copy is a miss.
      return value !== undefined && hash(value) === revision
        ? value
        : undefined;
    },

    async writeSnapshot(key, revision, text) {
      try {
        const entry = await snapshotEntry(key, revision);
        await entry?.cache.put(
          entry.url,
          new Response(encodeInChunks(text), {
            headers: {
              "cache-control": `public, max-age=${SNAPSHOT_MAX_AGE_S}`,
              "content-type": "application/json",
            },
          }),
        );
      } catch {
        // No copy: the next isolate reads KV.
      }
    },
  };
}

/** UTF-8 in chunks: a second whole copy of a decofile of megabytes, next to the
 *  text and the parsed blocks, is memory a booting isolate may not have. */
function encodeInChunks(text: string): ReadableStream<Uint8Array> {
  const utf8 = new TextEncoder();
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= text.length) return controller.close();
      let end = Math.min(at + CHUNK, text.length);
      // Never between the halves of a surrogate pair: each alone is U+FFFD.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end++;
      controller.enqueue(utf8.encode(text.slice(at, end)));
      at = end;
    },
  });
}
