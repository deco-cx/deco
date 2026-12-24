// deno-lint-ignore-file ban-types no-explicit-any
import type { UnionToIntersection } from "../deps.ts";

export type DotPrefix<T extends string> = T extends "" ? "" : `.${T}`;

// truncate on a given Count to avoid recursive types
type DotNestedKeysTruncate<T, Count extends number, Acc extends 0[] = []> =
  Acc["length"] extends Count ? ""
    : (T extends object ? {
        [K in Exclude<keyof T, symbol>]: T[K] extends Function ? never
          : Required<T>[K] extends any[] ?
              | `${K}`
              | `${K}${DotPrefix<
                DotNestedKeysTruncate<
                  Required<T>[K][number],
                  Count,
                  [0, ...Acc]
                >
              >}`
          : (
            | `${K}`
            | `${K}${DotPrefix<
              DotNestedKeysTruncate<T[K], Count, [0, ...Acc]>
            >}`
          );
      }[Exclude<keyof T, symbol>]
      : "") extends infer D ? Extract<D, string>
    : never;

export type DotNestedKeys<T> = NonNullable<T> extends (infer TE)[]
  ? DotNestedKeysTruncate<TE, 6>
  : DotNestedKeysTruncate<T, 6>;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Returns true if the key (also after repeated URL-decoding) is one that can
 * be used for prototype pollution.
 */
export const isUnsafeKey = (key: string): boolean => {
  let current = key;
  for (let i = 0; i < 5; i++) {
    if (UNSAFE_KEYS.has(current.trim())) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (decoded === current) return false;
    current = decoded;
  }
  return true; // too many encoding layers, treat as hostile
};

/**
 * Thrown when a hostile key (prototype pollution attempt) is detected.
 * Public routes translate it into an HTTP 400 (see runtime/middleware.ts).
 * The message intentionally does not echo the offending payload.
 */
export class UnsafeKeyError extends Error {
  constructor() {
    super("Bad request: invalid key in request");
    this.name = "UnsafeKeyError";
  }
}

/**
 * Finds an UnsafeKeyError in `err`, its `cause` chain or the `errors` of an
 * aggregated error, so callers that wrap errors still answer 400.
 */
export const findUnsafeKeyError = (
  err: unknown,
  depth = 0,
): UnsafeKeyError | undefined => {
  if (err instanceof UnsafeKeyError) return err;
  if (depth >= 8 || err === null || typeof err !== "object") return undefined;
  const { cause, errors } = err as { cause?: unknown; errors?: unknown };
  const nested = Array.isArray(errors) ? [cause, ...errors] : [cause];
  for (const e of nested) {
    const found = findUnsafeKeyError(e, depth + 1);
    if (found) return found;
  }
  return undefined;
};

/** Throws UnsafeKeyError if any dot-separated segment of the path is unsafe. */
export const assertSafePath = (path: string): void => {
  if (isUnsafeKey(path) || path.split(".").some((k) => isUnsafeKey(k))) {
    throw new UnsafeKeyError();
  }
};

const hasOwn = (o: unknown, k: PropertyKey): boolean =>
  o !== null && o !== undefined && Object.prototype.hasOwnProperty.call(o, k);

/**
 * Recursively validates parsed (JSON) data, throwing UnsafeKeyError when an
 * unsafe key (or an unsafe selectKeys path) is found.
 */
export const sanitizeDeep = <T>(value: T): T => {
  if (Array.isArray(value)) {
    for (const v of value) sanitizeDeep(v);
  } else if (value !== null && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (isUnsafeKey(k)) throw new UnsafeKeyError();
      sanitizeDeep((value as Record<string, unknown>)[k]);
    }
    const { __resolveType, keys } = value as Record<string, unknown>;
    if (
      typeof __resolveType === "string" &&
      __resolveType.endsWith("selectKeys") &&
      Array.isArray(keys)
    ) {
      for (const k of keys) {
        if (typeof k === "string") assertSafePath(k);
      }
    }
  }
  return value;
};

const pickPath = <T>(
  obj: T,
  current: Partial<T> | Array<any>,
  keys: string[],
) => {
  if (Array.isArray(obj)) {
    let idx = 0;
    for (const value of obj as Array<any>) {
      const cAsArray = current as Array<any>;
      cAsArray[idx] ??= Array.isArray(value) ? new Array(value.length) : {};
      pickPath(value, cAsArray[idx], keys);
      idx++;
    }
    return;
  }

  const [first, ...rest] = keys as [keyof T, ...string[]];
  if (isUnsafeKey(String(first))) throw new UnsafeKeyError();
  if (obj === null || obj === undefined) {
    return;
  }
  if (!hasOwn(obj, first)) {
    return;
  }
  if (keys.length === 1) {
    (current as Partial<T>)[first] = obj[first];
    return;
  }
  const c = current as Record<keyof T, {}>;
  if (!hasOwn(c, first)) {
    // only ever write own properties on the accumulator
    Object.defineProperty(c, first, {
      value: undefined,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (Array.isArray(obj[first])) {
    c[first] ??= new Array((obj[first] as Array<any>).length);
    let idx = 0;
    for (const value of (obj[first] as Array<any>)) {
      const cAsArray = c[first] as Array<any>;
      cAsArray[idx] ??= {};
      pickPath(value, cAsArray[idx], rest);
      idx++;
    }
    return;
  }
  c[first] ??= {};
  pickPath(obj[first], c[first], rest);
};

export type DeepPick<
  T,
  Path extends DotNestedKeys<T>,
> = T extends null ? never : UnionToIntersection<
  T extends (infer TE)[]
    ? Path extends DotNestedKeys<TE> ? DeepPick<TE, Path>[] : never
    : Path extends keyof T ? { [key in Path]: T[key] }
    : Path extends `${infer first}.${infer rest}`
      ? first extends keyof T
        ? rest extends DotNestedKeys<T[first]>
          ? { [k in first]: DeepPick<Required<T>[k], rest> }
        : Required<T>[first] extends (infer E1)[]
          ? rest extends DotNestedKeys<E1> ? {
              [k in first]: Required<T>[k] extends any[]
                ? DeepPick<Required<E1>, rest>
                : never;
            }
          : never
        : never
      : never
    : never
>;

/**
 * pick paths based on specified @param paths
 * @param obj the object that should be picked
 * @param paths the paths in the dot notation format e.g `a.b.c.d`, notice that for arrays the index is omitted and the key is selected for each element.
 * @returns the modified object.
 */
export const pickPaths = <T, K extends DotNestedKeys<T>>(
  obj: T,
  paths: K[],
): DeepPick<T, K> => {
  const newObj: Partial<T> | Array<any> = Array.isArray(obj)
    ? new Array(obj.length)
    : {};
  for (const path of paths) assertSafePath(path as string);
  for (const path of paths) {
    pickPath(obj, newObj as Partial<T>, (path as string).split("."));
  }

  return newObj as unknown as DeepPick<T, K>;
};

const isNumber = new RegExp("/^-?\d+\.?\d*$/");
/**
 * Builds an object based on a list of key/value pairs.
 */
export const buildObj = (
  partial: Record<string, any>,
  [keys, value]: [string[], string],
) => {
  if (keys.some((k) => isUnsafeKey(k) || isUnsafeKey(k.split("[")[0]))) {
    throw new UnsafeKeyError();
  }
  const [first, ...rest] = keys;
  let key: string | number = first;
  if (first.endsWith("]")) {
    const [arrKey, idx] = first.split("[");
    if (!hasOwn(partial, arrKey) || !Array.isArray(partial[arrKey])) {
      partial[arrKey] = [];
    }
    const idxNumber = +idx.substring(0, idx.length - 1);
    rest.unshift(idxNumber.toString());
    key = arrKey;
  } else if (
    rest.length > 0 &&
    (!hasOwn(partial, first) || typeof partial[first] !== "object" ||
      partial[first] === null)
  ) {
    partial[first] = {};
  }
  if (rest.length === 0) {
    partial[key] = isNumber.test(value) ? +value : value;
    return;
  }
  buildObj(partial[key], [rest, value]);
};

export const identity = <T>(value: T): T => value;

export const tryOrDefault = <R>(fn: () => R, defaultValue: R): R => {
  try {
    return fn();
  } catch {
    return defaultValue;
  }
};

const omitAtPath = (obj: unknown, parts: string[]): unknown => {
  if (!obj || typeof obj !== "object" || parts.length === 0) return obj;

  const [key, ...rest] = parts;

  // `*` fans the remaining path out over every array element / record value.
  if (key === "*") {
    if (Array.isArray(obj)) {
      return obj.map((v) => omitAtPath(v, rest));
    }
    return Object.fromEntries(
      Object.entries(obj as Record<string, unknown>).map(([k, v]) => [
        k,
        omitAtPath(v, rest),
      ]),
    );
  }

  // Preserve array shape: apply the same path to each element.
  if (Array.isArray(obj)) {
    return obj.map((v) => omitAtPath(v, parts));
  }

  const current = obj as Record<string, unknown>;

  if (rest.length === 0) {
    const copy = { ...current };
    delete copy[key];
    return copy;
  }

  // Omit is a no-op when the path is absent — never create `undefined` branches.
  if (!(key in current)) return current;

  return {
    ...current,
    [key]: omitAtPath(current[key], rest),
  };
};

/**
 * Removes properties from `obj` by path, immutably.
 *
 * Supports top-level keys (`"seoProps"`), nested dot-notation paths
 * (`"page.seo"`), and the `*` wildcard over record/array values
 * (`"page.productsMap.*.internalFlag"`). Prefer typed rest-destructuring
 * for top-level keys; reach for deepOmit on deep paths and dynamic keys.
 */
export const deepOmit = <T extends object>(obj: T, ...paths: string[]): T => {
  let result: unknown = obj;
  for (const path of paths) {
    result = omitAtPath(result, path.split("."));
  }
  return result as T;
};
