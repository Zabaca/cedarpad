// The page's side of a frame's `import`: the frame has no network of its own to the app (an
// opaque origin carries no cookies), so when its code imports a module the PAGE fetches it, with
// the viewer's session, and answers only for the paths `shared/component-module-paths.ts` lists
// for the canvas the page is on. Anything else is a 403 the frame sees as a failed import.
//
// A module the edge answered with a stand-in for a HELD Component (worker/held-components.ts)
// comes back marked in a header; the page, not the frame, is what shows that card.

import { componentModuleTier, HELD_COMPONENT_HEADER, type ModuleTier } from '../../shared/component-module-paths';
import { MAX_MODULE_SOURCE_CHARS } from '../../shared/component-frame-messages';
import type { HeldInfo } from '../held-component';

/** What the page answers a frame's module fetch with. */
export interface ModuleAnswer {
  status: number;
  body: string;
  /** Set when the edge answered with the stand-in for a held Component. */
  held?: HeldInfo;
}

export function heldInfoFromHeader(value: string | null): HeldInfo | null {
  if (!value) return null;
  try {
    const v = JSON.parse(decodeURIComponent(value)) as Partial<HeldInfo>;
    if (typeof v.module !== 'string' || typeof v.canvasId !== 'string' || typeof v.by !== 'string') return null;
    if (typeof v.rev !== 'number' || !Number.isInteger(v.rev) || v.rev < 1) return null;
    return { module: v.module, canvasId: v.canvasId, by: v.by, rev: v.rev };
  } catch {
    return null;
  }
}

export interface ModuleFetcherDeps {
  /** The page's origin: a module on any other origin is refused. */
  origin: string;
  /** The canvas the page itself is on. Never a value the frame names. */
  canvasId: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Waits between tries of a module that is not there yet (a file the container is still
   *  writing) or whose server answered a 5xx. Same budget as the loader's own retry. */
  retryDelaysMs?: readonly number[];
  /** The clock the per-path spelling count ages by. */
  now?: () => number;
}

const DEFAULT_DELAYS = [200, 500, 900, 1500];
/** The tiers whose files are written by the container as they are asked for. */
const WRITTEN_ON_DEMAND: ReadonlySet<ModuleTier> = new Set(['own', 'shared', 'platform']);
/** How long a finished answer for a component file is reused: a page full of cards embeds the
 *  same sibling and shared modules, and asks for each at once. Dependencies and core files do
 *  not change under a page, so those are reused for its life. */
const COMPONENT_REUSE_MS = 3_000;

const forbidden: ModuleAnswer = { status: 403, body: '' };
const tooMany: ModuleAnswer = { status: 429, body: '' };

/** How many different queries one path is fetched under within one reuse window. The loader uses a handful
 *  per module (a nonce per tier and retry, a revision per edit); this is room for a long
 *  session of edits and no room for a loop. */
export const MAX_VARIANTS_PER_PATH = 200;

/** The rate at which a page may fetch spellings it has not fetched before, over all paths: a
 *  burst for a board full of cards loading at once (each with its entry nonce and a retry or two),
 *  then a steady rate that is an edit's worth of fresh revisions and not a loop's. */
export const NEW_SPELLINGS_BURST = 300;
export const NEW_SPELLINGS_PER_SECOND = 40;

/** The query keys the loader and vite use on a module request, and what a value may look like.
 *  Anything else is a way to ask the shared dev server for something new under the same path. */
const QUERY_KEYS = ['c', 'import', 'n', 'r', 't', 'v'] as const;
const QUERY_VALUE = /^[A-Za-z0-9_.-]{0,64}$/;

/**
 * The query to fetch a module under, or null when the request carries one that is not ours.
 * A dependency or a core file has no use for any (vite's `?v=` and `?t=` are cache hints and
 * the same file comes back without them), so it is fetched under none: one spelling, shared
 * by every card. A component file keeps only the loader's own keys, in a fixed order.
 */
export function canonicalQuery(params: URLSearchParams, tier: ModuleTier): string | null {
  for (const [k, v] of params) {
    if (!(QUERY_KEYS as readonly string[]).includes(k) || !QUERY_VALUE.test(v)) return null;
  }
  if (tier === 'deps' || tier === 'core') return '';
  const kept = QUERY_KEYS.flatMap((k) => {
    const all = params.getAll(k);
    if (all.length > 1) return [null];
    // vite's `?import` is a bare flag: `?import=` is not the same request to it.
    return all.length === 1 ? [k === 'import' && all[0] === '' ? k : `${k}=${all[0]}`] : [];
  });
  if (kept.includes(null)) return null;
  return kept.length ? `?${kept.join('&')}` : '';
}

/**
 * Build the page's module fetcher for one canvas. `fetchModule(url)` never throws: a refusal,
 * a missing file and a server error all come back as a status, which is what the frame's
 * `import` turns into its own error.
 */
export function createModuleFetcher(deps: ModuleFetcherDeps): (url: string) => Promise<ModuleAnswer> {
  const doFetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = deps.retryDelaysMs ?? DEFAULT_DELAYS;
  const reuse = new Map<string, Promise<ModuleAnswer>>();
  const now = deps.now ?? (() => Date.now());
  const variants = new Map<string, Map<string, number>>();
  // A token bucket for spellings not seen before (`NEW_SPELLINGS_BURST`, refilled at
  // `NEW_SPELLINGS_PER_SECOND`), shared by every card of the page.
  let fresh = { tokens: NEW_SPELLINGS_BURST, at: now() };
  const takeFresh = (t: number): boolean => {
    fresh = { tokens: Math.min(NEW_SPELLINGS_BURST, fresh.tokens + ((t - fresh.at) / 1000) * NEW_SPELLINGS_PER_SECOND), at: t };
    if (fresh.tokens < 1) return false;
    fresh.tokens -= 1;
    return true;
  };

  async function load(path: string, tier: ModuleTier, isEntry: boolean): Promise<ModuleAnswer> {
    // The entry URL of a load carries its own nonce and the frame's loader walks the tiers and
    // retries with fresh ones, so a 404 there is an answer. A module another one imports has one
    // URL, and a file that was written a moment ago may not be served yet.
    const retry404 = WRITTEN_ON_DEMAND.has(tier) && !isEntry;
    const budget = isEntry ? Math.min(2, delays.length) : retry404 ? delays.length : Math.min(2, delays.length);
    for (let attempt = 0; ; attempt++) {
      let answer: ModuleAnswer;
      try {
        const res = await doFetch(path, { credentials: 'same-origin' });
        const text = res.ok ? await res.text() : '';
        if (text.length > MAX_MODULE_SOURCE_CHARS) return { status: 413, body: '' };
        const held = res.ok ? heldInfoFromHeader(res.headers.get(HELD_COMPONENT_HEADER)) : null;
        answer = { status: res.status, body: text, ...(held ? { held } : {}) };
      } catch {
        answer = { status: 502, body: '' };
      }
      const transient = answer.status >= 500 || (retry404 && answer.status === 404);
      if (!transient || attempt >= budget) return answer;
      await sleep(delays[attempt] ?? 1500);
    }
  }

  return async function fetchModule(rawUrl: string): Promise<ModuleAnswer> {
    let url: URL;
    try {
      url = new URL(rawUrl, deps.origin);
    } catch {
      return forbidden;
    }
    if (url.origin !== deps.origin || url.hash) return forbidden;
    const tier = componentModuleTier(url.pathname, url.search, deps.canvasId);
    if (!tier) return forbidden;
    const query = canonicalQuery(url.searchParams, tier);
    if (query === null) return forbidden;
    const key = `${url.pathname}${query}`;
    const kept = reuse.get(key);
    if (kept) return kept;
    // A card could ask for one path under endless queries and have the shared dev server
    // compile each: only so many spellings of a path are fetched for a page.
    // A spelling counts for as long as its answer is reused (`COMPONENT_REUSE_MS`): after that it
    // is one more fetch like any, so a long editing session (a fresh revision each save) is never
    // cut off, and a loop is still held to this many a window.
    const t = now();
    const spellings = variants.get(url.pathname) ?? new Map<string, number>();
    for (const [spelling, at] of spellings) if (t - at >= COMPONENT_REUSE_MS) spellings.delete(spelling);
    if (!spellings.has(key)) {
      if (spellings.size >= MAX_VARIANTS_PER_PATH) return tooMany;
      // The count barely binds once spellings age out, so a spelling not seen before also has its
      // own, lower rate for the page: each one is a fresh compile on the shared dev server.
      if (!takeFresh(t)) return tooMany;
    }
    spellings.set(key, t);
    variants.set(url.pathname, spellings);
    const pending = load(key, tier, url.searchParams.has('n'));
    reuse.set(key, pending);
    // A failure is never kept, and neither is a component file for long: the next ask asks again.
    void pending.then((a) => {
      if (a.status !== 200) reuse.delete(key);
      else if (WRITTEN_ON_DEMAND.has(tier)) setTimeout(() => reuse.delete(key), COMPONENT_REUSE_MS);
    });
    return pending;
  };
}
